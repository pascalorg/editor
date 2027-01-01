import { InstancedMesh, Mesh, type Object3D } from 'three'
import { getLiveOverlays, getScopedLayoutRevision, isLayoutObserved } from '../lib/layer-pass'
import { SHADOW_ONLY_LAYER } from '../lib/layers'
import { heldReasons } from '../lib/scene-visibility'
import type { RenderPassInput } from './static-render-pass'
import type { PartitionedSnapshot } from './static-render-slices'
import { releasedBatchSources } from './static-render-sources'
import {
  type BakedSlice,
  COLOR_LAYERS,
  isDynamicLevelChild,
  isStaticRenderLive,
} from './static-render-types'

const SHADOW_ONLY_MASK = 1 << SHADOW_ONLY_LAYER

const liveSubtrees = new WeakMap<BakedSlice, ReadonlySet<Object3D>>()

/**
 * The objects that `slice` draws with everything under them, whether natively, pooled or merged.
 * An entry that stands in for its source draws only that mesh.
 */
export function liveSubtreesOf(slice: BakedSlice): ReadonlySet<Object3D> {
  let subtrees = liveSubtrees.get(slice)
  if (!subtrees) {
    const whole = slice.liveObjects.filter(({ object, source }) => object === source)
    subtrees = new Set(whole.map(({ object }) => object))
    liveSubtrees.set(slice, subtrees)
  }
  return subtrees
}

const checkedSlices = new WeakSet<BakedSlice>()

/**
 * `capturedSources` only grows, so a storey baked again on its own still claims the sources that
 * its first bake drew and that a batch held during the second. They are dropped on the frame of
 * that bake, while the batch still holds them.
 */
function forgetHeldSources(snap: PartitionedSnapshot): void {
  for (const levelId of snap.excludedFromPools) {
    const slice = snap.levels.get(levelId)
    if (!slice?.levelObj || slice.pendingBake || checkedSlices.has(slice)) continue
    checkedSlices.add(slice)
    const live = liveSubtreesOf(slice)
    const visit = (node: Object3D) => {
      if (live.has(node) || node.userData.compilerProxy || node.userData.compilerStandIn) return
      if (heldReasons(node)?.has('batched')) snap.capturedSources.delete(node)
      for (const child of node.children) visit(child)
    }
    visit(slice.levelObj)
  }
}

type Mounted = { revision: number; roots: Object3D[] }
const mountedSince = new WeakMap<BakedSlice, Mounted>()

/**
 * Where an item has mounted a model since its bake, and no list names it: the next detail of a
 * batched item, or the first model of one that had none. Listed again when the layout changes.
 */
function mountedRoots({ scene, snap }: RenderPassInput, listed: boolean): Object3D[] {
  const observed = isLayoutObserved(scene)
  const all: Object3D[] = []
  for (const slice of [snap.root, ...snap.levels.values()]) {
    const revision = getScopedLayoutRevision([slice.levelObj ?? scene])
    let mounted = mountedSince.get(slice)
    if (!mounted || !observed || mounted.revision !== revision) {
      mounted = { revision, roots: [] }
      const { roots } = mounted
      slice.sources.forEachReleased(listed, (root) => void roots.push(root))
      mountedSince.set(slice, mounted)
    }
    all.push(...mounted.roots)
  }
  return all
}

/** What the ancestors of an object say about it. */
type Place = {
  attached: boolean
  /** Visible, and not drawn along with an ancestor. */
  open: boolean
  clipped: boolean
  shadowOnly: boolean
  live: ReadonlySet<Object3D>
  posed: boolean
}

const standIns = new WeakMap<Object3D, Mesh>()

const drawsUnder = (node: Object3D): boolean =>
  node.children.some(
    (child) =>
      child.visible &&
      ('isMesh' in child || 'isLine' in child || 'isSprite' in child || drawsUnder(child)),
  )

/**
 * What to submit so that only `mesh` itself is drawn. The bake has judged its children one by one,
 * and submitting their parent would draw them again.
 */
function alone(mesh: Mesh): Mesh {
  if ('isSkinnedMesh' in mesh || 'isBatchedMesh' in mesh || !drawsUnder(mesh)) return mesh
  const instanced = 'isInstancedMesh' in mesh ? (mesh as InstancedMesh) : null
  let standIn = standIns.get(mesh)
  if (!standIn) {
    standIn = instanced
      ? new InstancedMesh(mesh.geometry, mesh.material, 0)
      : new Mesh(mesh.geometry, mesh.material)
    // Whether a draw is being hovered or edited is read from its ancestors.
    standIn.parent = mesh
    standIn.matrixAutoUpdate = standIn.matrixWorldAutoUpdate = false
    standIns.set(mesh, standIn)
  }
  const { name, geometry, material, layers, matrixWorld, userData } = mesh
  const { castShadow, receiveShadow, renderOrder, frustumCulled } = mesh
  const { onBeforeRender, onAfterRender, customDepthMaterial, customDistanceMaterial } = mesh
  Object.assign(standIn, { name, geometry, material, layers, matrixWorld, userData })
  Object.assign(standIn, { castShadow, receiveShadow, renderOrder, frustumCulled })
  Object.assign(standIn, { onBeforeRender, onAfterRender })
  Object.assign(standIn, { customDepthMaterial, customDistanceMaterial })
  if (instanced) {
    const { count, instanceMatrix, instanceColor, boundingSphere } = instanced
    Object.assign(standIn, { count, instanceMatrix, instanceColor })
    if (boundingSphere) Object.assign(standIn, { boundingSphere })
  }
  return standIn
}

/**
 * Submits the meshes that draw themselves although the bake has left them out: those that a batch
 * held during the bake and has released since, those of a model mounted since, and those under a
 * hovered or selected object. Each is left out when the bake, a live storey, a live group or an earlier step draws it already.
 */
export function collectReleasedSources(
  input: RenderPassInput,
  liveLevelObjs: ReadonlySet<Object3D>,
  sectionClipActive: boolean,
  sectionClipShadows: boolean,
): void {
  const { scene, snap } = input
  forgetHeldSources(snap)
  const released = releasedBatchSources(scene)
  const interactive = input.activeInteractiveObjects
  const mounted = mountedRoots(input, released !== undefined)
  if (!released?.size && !interactive?.length && mounted.length === 0) return

  const storeys = new Map<Object3D, BakedSlice>()
  for (const slice of snap.levels.values()) if (slice.levelObj) storeys.set(slice.levelObj, slice)
  const drawnWhole = (object: Object3D, live: ReadonlySet<Object3D>) =>
    live.has(object) ||
    (object.parent !== null && storeys.has(object.parent) && isDynamicLevelChild(object))

  const nowhere: Place = {
    attached: false,
    open: false,
    clipped: false,
    shadowOnly: false,
    live: new Set(),
    posed: true,
  }
  const live = liveSubtreesOf(snap.root)
  const top: Place = { ...nowhere, attached: true, open: scene.visible, live }
  const places = new Map<Object3D, Place>()
  const placeOf = (object: Object3D | null): Place => {
    if (!object) return nowhere
    if (object === scene) return top
    let place = places.get(object)
    if (!place) {
      const outer = placeOf(object.parent)
      const storey = storeys.get(object)
      place = {
        attached: outer.attached,
        open:
          outer.open &&
          object.visible &&
          !liveLevelObjs.has(object) &&
          !drawnWhole(object, outer.live),
        clipped: outer.clipped || object === snap.sectionRoot,
        shadowOnly: outer.shadowOnly || Boolean(input.activeShadowOnlyLevels?.has(object)),
        live: storey ? liveSubtreesOf(storey) : outer.live,
        posed: false,
      }
      places.set(object, place)
    }
    return place
  }
  /** Siblings share their ancestors, so each is posed once. */
  const pose = (object: Object3D) => {
    const place = places.get(object)
    if (!place || place.posed) return
    if (object.parent) pose(object.parent)
    object.updateWorldMatrix(false, false)
    place.posed = true
  }

  const found = new Map<Mesh, Place>()
  const consider = (mesh: Mesh) => {
    if (!mesh.visible || snap.capturedSources.has(mesh)) return
    const place = placeOf(mesh.parent)
    if (!place.open || drawnWhole(mesh, place.live)) return
    const { mask } = mesh.layers
    const drawn =
      (mask & COLOR_LAYERS) !== 0
        ? !place.shadowOnly
        : input.shadowsRenderingThisFrame && mesh.castShadow && (mask & SHADOW_ONLY_MASK) !== 0
    if (drawn) found.set(mesh, place)
  }
  for (const mesh of released ?? []) {
    if (!snap.capturedSources.has(mesh) && !placeOf(mesh.parent).attached) released!.delete(mesh)
    else consider(mesh as Mesh)
  }
  const walk = (node: Object3D) => {
    // The children of a stand-in are built when they are read, and its pages draw them.
    if (!node.visible || node.userData.compilerProxy || node.userData.compilerStandIn) return
    if ('isMesh' in node) consider(node as Mesh)
    for (const child of node.children) walk(child)
  }
  for (const object of mounted) walk(object)
  for (const object of interactive ?? []) walk(object)
  if (found.size === 0) return

  const { activeChildren: active, clippedActiveChildren: clippedActive } = input.buffers
  const submitted = new Set<Object3D>()
  for (const list of [active, clippedActive]) {
    for (const object of list) {
      if (places.has(object) || found.has(object as Mesh)) submitted.add(object)
    }
  }
  const isSubmitted = (object: Object3D | null): boolean =>
    object !== null && (submitted.has(object) || isSubmitted(object.parent))

  for (const [mesh, { clipped }] of found) {
    if (submitted.size > 0 && isSubmitted(mesh)) continue
    if (mesh.parent) pose(mesh.parent)
    mesh.updateWorldMatrix(false, false)
    const cut = (mesh.layers.mask & COLOR_LAYERS) !== 0 ? sectionClipActive : sectionClipShadows
    ;(clipped && cut ? clippedActive : active).push(alone(mesh))
  }
}

function updateAncestorsWorldMatrix(object: Object3D | null, scene: Object3D): void {
  if (!object) return
  if (object !== scene) updateAncestorsWorldMatrix(object.parent, scene)
  object.updateWorldMatrix(false, false)
}

/**
 * Submits `staticRenderLive` controls (3D handles, gizmos, drag previews, measurement guides)
 * portaled into baked containers (levels, buildings, sites, or individual nodes). Runs on every
 * frame — including steady frames — so controls appear, move and disappear without level rebakes.
 */
export function collectLiveOverlays(
  input: RenderPassInput,
  liveLevelObjs: ReadonlySet<Object3D>,
): void {
  const { scene, snap, activeShadowOnlyLevels } = input
  const observed = getLiveOverlays(scene)
  let candidates: ReadonlySet<Object3D>
  if (observed) {
    if (observed.size === 0) return
    candidates = observed
  } else {
    const found = new Set<Object3D>()
    const scan = (container: Object3D | null) => {
      if (!container) return
      for (let i = 0; i < container.children.length; i++) {
        const child = container.children[i]!
        if (isStaticRenderLive(child)) found.add(child)
      }
    }
    for (const slice of snap.levels.values()) scan(slice.levelObj)
    for (const { container } of snap.root.linkedTemplateContainers) scan(container)
    for (const { object } of snap.root.watchedAncestors) scan(object)
    if (found.size === 0) return
    candidates = found
  }

  const { activeChildren: active, clippedActiveChildren: clippedActive } = input.buffers
  const submitted = new Set<Object3D>(liveLevelObjs)
  for (let i = 0; i < active.length; i++) submitted.add(active[i]!)
  for (let i = 0; i < clippedActive.length; i++) submitted.add(clippedActive[i]!)

  for (const overlay of candidates) {
    if (!overlay.visible || submitted.has(overlay)) continue
    let attached = false
    let skip = false
    for (let parent = overlay.parent; parent; parent = parent.parent) {
      if (parent === scene) {
        attached = scene.visible
        break
      }
      if (
        !parent.visible ||
        submitted.has(parent) ||
        candidates.has(parent) ||
        activeShadowOnlyLevels?.has(parent)
      ) {
        skip = true
        break
      }
    }
    if (!attached || skip) continue
    updateAncestorsWorldMatrix(overlay.parent, scene)
    overlay.updateWorldMatrix(true, true)
    active.push(overlay)
    submitted.add(overlay)
  }
}
