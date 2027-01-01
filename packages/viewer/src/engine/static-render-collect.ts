import { Box3, type InstancedMesh, type Mesh, type Object3D } from 'three'
import { getLayoutRevision, isLayoutObserved } from '../lib/layer-pass'
import { SHADOW_ONLY_LAYER } from '../lib/layers'
import type { DynamicLinkedVisualPool } from './static-render-dynamic-consolidate'
import type { InteriorSegment, MergeSource } from './static-render-merge'
import type { PartitionedSnapshot } from './static-render-slices'
import type { SliceSources } from './static-render-sources'
import type { FrameView } from './static-render-steady'
import { collectTransversal } from './static-render-transversal'
import {
  type BakedSlice,
  COLOR,
  COLOR_LAYERS,
  type CullableMesh,
  createPoolSource,
  HIDDEN,
  type InteriorGatedChunk,
  isDynamicLevelChild,
  publishRanges,
  type RangedMesh,
  SHADOW,
} from './static-render-types'

const SHADOW_ONLY_MASK = 1 << SHADOW_ONLY_LAYER
const _box = new Box3()

/** One range per authored mesh of a held interior chunk, in the order its sources were merged. */
export function interiorSegments(sources: readonly MergeSource[], pad: number): InteriorSegment[] {
  const segments: InteriorSegment[] = []
  let start = 0
  for (const { sourceMesh, geometry, matrix, count } of sources) {
    const source = sourceMesh as Mesh
    let segment = segments[segments.length - 1]
    if (segment?.source !== source) {
      segment = { source, start, count: 0, bounds: new Box3(), origin: createPoolSource(source) }
      segments.push(segment)
    }
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    const bounds = _box.copy(geometry.boundingBox!).applyMatrix4(matrix)
    segment.bounds.union(bounds.expandByScalar(pad))
    segment.count += count
    start += count
  }
  return segments
}

/**
 * Publishes the ranges of `entry` whose sources are revealed or cast from hiding. A source that no
 * longer matches its copy leaves every chunk that holds it and lands in `drifted`, with whether a
 * section cut clips it.
 */
function syncInteriorChunk(
  entry: InteriorGatedChunk,
  view: FrameView,
  levelShadowOnly: boolean,
  shadowsRendering: boolean,
  drifted: Map<Mesh, boolean>,
): void {
  publishRanges(entry, (i) => {
    const { source, origin } = entry.segments[i]!
    const { mask } = source.layers
    const color = (mask & COLOR_LAYERS) !== 0
    const casts = shadowsRendering && (color || (mask & SHADOW_ONLY_MASK) !== 0)
    const state = color && !levelShadowOnly ? COLOR : casts ? SHADOW : HIDDEN
    if (state === HIDDEN || !view.shows(source)) return HIDDEN
    if (!view.drifted(origin)) return state
    if (source.matrixWorldNeedsUpdate) source.updateWorldMatrix(true, false)
    view.natives.add(source)
    drifted.set(source, entry.clipped === true)
    return HIDDEN
  })
}

/**
 * The objects whose meshes may draw themselves without the bake knowing: those the viewer names, and
 * the item models that were mounted or handed back since. An item outside the levels never makes its
 * slice stale, so nothing else would draw it after its detail level has switched.
 */
export function selfDrawn(
  scene: Object3D,
  { root, levels }: PartitionedSnapshot,
  interactive: readonly Object3D[] = [],
): Object3D[] {
  const objects = [...interactive]
  for (const object of releasedObjects(root.sources, scene)) objects.push(object)
  for (const { sources } of levels.values()) {
    for (const object of releasedObjects(sources, scene)) objects.push(object)
  }
  return objects
}

type Released = { revision: number; found: Object3D[] }
const released = new WeakMap<SliceSources, Released>()

/** A mask and a list of children, all this reads, never change without a new layout revision. */
function releasedObjects(sources: SliceSources, scene: Object3D): Object3D[] {
  const known = released.get(sources)
  if (known?.revision === getLayoutRevision() && isLayoutObserved(scene)) return known.found
  const found: Object3D[] = []
  sources.forEachReleased(false, (object) => found.push(object))
  released.set(sources, { revision: getLayoutRevision(), found })
  return found
}

type LateVisuals = { baked: ReadonlySet<Object3D>; revision: number; found: Object3D[] }
const lateVisuals = new WeakMap<BakedSlice, LateVisuals>()

/**
 * Visits the visible `LinkedVisual`s of a linked storey that its bake never saw, because they
 * mounted later or sat under a hidden group. They are listed again only when the layout changes.
 */
function visitLateVisuals(
  slice: BakedSlice,
  view: FrameView,
  visit: (visual: Object3D) => void,
): void {
  let late = lateVisuals.get(slice)
  if (!late) {
    const baked = new Set(slice.liveObjects.flatMap(({ object, source }) => [object, source]))
    late = { baked, revision: -1, found: [] }
    lateVisuals.set(slice, late)
  }
  const { baked, revision } = late
  if (revision !== getLayoutRevision() || !isLayoutObserved(view.scene)) {
    const found: Object3D[] = []
    const walk = (node: Object3D) => {
      if (baked.has(node) || node.userData.compilerProxy === true) return
      if (node.userData.linkedVisual === true) found.push(node)
      else if (!('isMesh' in node) && !('isClippingGroup' in node) && !('isLOD' in node)) {
        for (const child of node.children) walk(child)
      }
    }
    for (const child of slice.levelObj?.children ?? []) {
      if (child.userData.linkedLevelProxy === true) walk(child)
    }
    late.found = found
    late.revision = getLayoutRevision()
  }
  for (const visual of late.found) if (visual.children.length && view.shows(visual)) visit(visual)
}

type SiteBatches = { revision: number; found: { batch: Object3D; clipped: boolean }[] }
const siteBatches = new WeakMap<BakedSlice, SiteBatches>()

/**
 * The batches of items outside the levels that the bake of `slice` never saw: the first one of a
 * material, or the mesh that replaced one which outgrew its buffers. They are listed again only
 * when the layout changes.
 */
function lateSiteBatches(slice: BakedSlice, scene: Object3D): SiteBatches['found'] {
  const known = siteBatches.get(slice)
  if (known?.revision === getLayoutRevision() && isLayoutObserved(scene)) return known.found
  const baked = new Set(slice.liveObjects.map(({ object }) => object))
  const levels = new Set(slice.discoveredLevels.map(({ object }) => object))
  const containers = new Set(slice.linkedTemplateContainers.map(({ container }) => container))
  const found: SiteBatches['found'] = []
  const walk = (node: Object3D, clipped: boolean) => {
    if (node.userData.nodeBatch === true) {
      // The scan of these containers pushes their linked templates, which are batches too.
      const scanned = node.userData.linkedTemplate === true && containers.has(node.parent!)
      if (!scanned && !baked.has(node)) found.push({ batch: node, clipped })
      return
    }
    // A batch hangs on the site or on a building, never inside a model or a compiled storey.
    if ('isMesh' in node || levels.has(node) || slice.compilerRoots.includes(node)) return
    if (node.userData.itemModelSettled !== undefined) return
    const inside = clipped || node === slice.sectionRoot
    for (const child of node.children) walk(child, inside)
  }
  walk(slice.islandRoot ?? scene, slice.clipped)
  siteBatches.set(slice, { revision: getLayoutRevision(), found })
  return found
}

/** Pushes what a compiled subtree still draws itself once some of its pages are drawn merged. */
function collectCompiledRemainder(
  node: Object3D,
  intact: ReadonlySet<Object3D>,
  intactParents: ReadonlySet<Object3D>,
  view: FrameView,
  pools: DynamicLinkedVisualPool,
  active: Object3D[],
): void {
  if (!view.shows(node) || intact.has(node)) return
  if (intactParents.has(node)) {
    for (const child of node.children) {
      collectCompiledRemainder(child, intact, intactParents, view, pools, active)
    }
  } else if ('isMesh' in node ? !poolBatch(node, false, pools) : node.children.length > 0) {
    pushCompiled(node, view, active)
  }
}

function pushCompiled(node: Object3D, view: FrameView, active: Object3D[]): void {
  active.push(node)
  // The stand-in of an authored node builds its meshes when it is traversed or posed.
  if (!node.userData.compilerStandIn) view.natives.add(node)
  const visit = (page: Object3D) => {
    if (page.userData.compilerStandIn) return
    view.uncopy(page)
    for (const child of page.children) visit(child)
  }
  visit(node)
}

/**
 * Whether the owner of a batch left nothing to draw in it. An empty linked template still casts,
 * because its shadow pass draws other instances.
 */
function isEmptyBatch(batch: Object3D, view: FrameView, shadowsRendering: boolean): boolean {
  if ('isBatchedMesh' in batch) {
    return view.read(() => !(batch as { _matricesTexture?: unknown })._matricesTexture)
  }
  if (!('isInstancedMesh' in batch)) return false
  if (view.read(() => (batch as InstancedMesh).count > 0)) return false
  return !(shadowsRendering && batch.castShadow && batch.userData.linkedTemplate === true)
}

function poolBatch(object: Object3D, clipped: boolean, pools: DynamicLinkedVisualPool): boolean {
  return (
    'isInstancedMesh' in object &&
    (object as InstancedMesh).count > 0 &&
    pools.draw(object, clipped)
  )
}

export function collectSliceDrawables(
  slice: BakedSlice,
  view: FrameView,
  sectionClipActive: boolean,
  sectionClipShadows: boolean,
  shadowsRendering: boolean,
  active: Object3D[],
  clippedActive: Object3D[],
  cullables: { mesh: Object3D; worldBounds: CullableMesh['worldBounds'] }[],
  restoreMasks: { object: Object3D; mask: number }[],
  pools: DynamicLinkedVisualPool,
  intact: Set<Object3D>,
  ranged: RangedMesh[],
): number {
  const pushTarget = (obj: Object3D, clipped: boolean) => {
    if (sectionClipActive && clipped) clippedActive.push(obj)
    else active.push(obj)
  }
  const pushNative = (obj: Object3D, clipped: boolean) => {
    view.natives.add(obj)
    view.uncopy(obj)
    pushTarget(obj, clipped)
  }
  const pushShadowOnly = (obj: Object3D, clipped: boolean) => {
    restoreMasks.push({ object: obj, mask: obj.layers.mask })
    obj.layers.mask = SHADOW_ONLY_MASK
    obj.visible = true
    if (sectionClipShadows && clipped) clippedActive.push(obj)
    else active.push(obj)
  }

  const pushBatch = (batch: Object3D, clipped: boolean) => {
    if (!view.shows(batch) || intact.has(batch) || isEmptyBatch(batch, view, shadowsRendering)) {
      return
    }
    if (batch.matrixWorldNeedsUpdate) batch.updateWorldMatrix(true, false)
    if (!poolBatch(batch, clipped, pools)) pushNative(batch, clipped)
  }

  for (let i = 0; i < slice.lights.length; i++) {
    const light = slice.lights[i]!
    if (!view.shows(light)) continue
    light.updateWorldMatrix(true, false)
    view.moves(light)
    if (light.target) {
      light.target.updateWorldMatrix(true, false)
      view.movers.push(light.target)
    }
    active.push(light)
  }

  const intactParents = new Set<Object3D>()
  if (slice.compilerRoots.length > 0) {
    for (const source of intact) {
      for (let node = source.parent; node && !intactParents.has(node); node = node.parent) {
        intactParents.add(node)
      }
    }
  }
  for (let i = 0; i < slice.compilerRoots.length; i++) {
    const root = slice.compilerRoots[i]!
    if (!view.shows(root)) continue
    if (intactParents.has(root)) {
      collectCompiledRemainder(root, intact, intactParents, view, pools, active)
    } else pushCompiled(root, view, active)
  }

  // Dynamically scan building containers for `linkedTemplate` batches created/replaced by
  // `LinkedLevelSystem` (`publishGroup` on prototype edit, Walk entry, or floor toggle).
  for (let i = 0; i < slice.linkedTemplateContainers.length; i++) {
    const { container, clipped } = slice.linkedTemplateContainers[i]!
    if (!view.shows(container)) continue
    const children = container.children
    for (let c = 0; c < children.length; c++) {
      const child = children[c]!
      if (child.userData.linkedTemplate === true) pushBatch(child, clipped)
    }
  }

  if (!slice.levelObj) {
    for (const { batch, clipped } of lateSiteBatches(slice, view.scene)) pushBatch(batch, clipped)
  }

  // Dynamically scan `slice.levelObj.children` for runtime-managed `nodeBatch` (`item-batch`),
  // `linkedLevelProxy`, `linkedVisual`, and level-mounted `linkedTemplate`
  // objects that toggle `visible`, mutate `geometry.index`, or mount/replace after bake.
  let lvActive = 0
  if (slice.levelObj && view.shows(slice.levelObj)) {
    const children = slice.levelObj.children
    for (let c = 0; c < children.length; c++) {
      const child = children[c]!
      if (!isDynamicLevelChild(child) || !view.shows(child) || intact.has(child)) continue
      if (isEmptyBatch(child, view, shadowsRendering)) continue
      if ('isMesh' in child) {
        if (child.matrixWorldNeedsUpdate) child.updateWorldMatrix(true, false)
        if (!poolBatch(child, slice.clipped, pools)) pushNative(child, slice.clipped)
        continue
      }
      if (child.children.length === 0) continue
      child.updateWorldMatrix(true, true)
      lvActive++
      if (pools.draw(child, slice.clipped)) continue
      view.moves(child)
      pushTarget(child, slice.clipped)
    }
  }

  for (let i = 0; i < slice.bakedStatic.length; i++) {
    const entry = slice.bakedStatic[i]!
    entry.mesh.visible = true
    pushTarget(entry.mesh, entry.clipped === true)
    cullables.push(entry)
  }

  for (let i = 0; i < slice.bakedInstanced.length; i++) {
    const entry = slice.bakedInstanced[i]!
    entry.mesh.visible = true
    pushTarget(entry.mesh, entry.clipped === true)
    cullables.push(entry)
  }

  for (let i = 0; i < slice.gatedBaked.length; i++) {
    const entry = slice.gatedBaked[i]!
    if (entry.gate && view.shows(entry.gate)) {
      entry.mesh.visible = true
      pushTarget(entry.mesh, entry.clipped === true)
      cullables.push(entry)
    }
  }

  const drifted = new Map<Mesh, boolean>()
  for (const entry of slice.interiorGated) {
    if (entry.gate && !view.shows(entry.gate)) continue
    syncInteriorChunk(entry, view, false, shadowsRendering, drifted)
    if (entry.shadowRuns.length === 0) continue
    ranged.push(entry)
    if (entry.colorRuns.length === 0) {
      pushShadowOnly(entry.mesh, entry.clipped === true)
    } else {
      entry.mesh.visible = true
      pushTarget(entry.mesh, entry.clipped === true)
    }
  }
  for (const [source, clipped] of drifted) {
    const held = (source.layers.mask & COLOR_LAYERS) === 0
    pushTarget(source, clipped && (!held || sectionClipShadows))
  }

  const liveTransversals = slice.transversalGates.length > 0 ? new Set<Object3D>() : null
  for (let i = 0; i < slice.transversalGates.length; i++) {
    const tg = slice.transversalGates[i]!
    if (!view.shows(tg.root)) {
      liveTransversals!.add(tg.root)
      continue
    }
    const clipActive = view.read(() => Boolean(tg.clip.enabled && tg.clip.clippingPlanes?.length))
    const displayChanged =
      tg.root.children.length !== tg.bakedChildCount ||
      (tg.root.children[0] ?? null) !== tg.bakedFirstChild
    if (clipActive || displayChanged) {
      tg.root.updateWorldMatrix(true, true)
      view.moves(tg.root)
      pushTarget(tg.root, true)
      liveTransversals!.add(tg.root)
    }
  }

  for (let i = 0; i < slice.transversalGated.length; i++) {
    const entry = slice.transversalGated[i]!
    if (liveTransversals?.has(entry.transversalRoot)) continue
    if (entry.gate && !view.shows(entry.gate)) continue
    entry.mesh.visible = true
    pushTarget(entry.mesh, entry.clipped === true)
    cullables.push(entry)
  }

  for (let i = 0; i < slice.liveObjects.length; i++) {
    const entry = slice.liveObjects[i]!
    if (entry.transversalRoot && liveTransversals?.has(entry.transversalRoot)) continue
    const obj = entry.object
    if (!view.shows(entry.source)) continue
    // Its native draw already covers the groups this stand-in was split off for.
    if (obj !== entry.source && drifted.has(entry.source as Mesh)) continue
    if (collectTransversal(entry, view, intact, (node) => pushTarget(node, entry.clipped))) {
      lvActive++
      continue
    }
    let shadowOnlyOverride = false
    if (entry.checkLayerMask && (entry.source.layers.mask & COLOR_LAYERS) === 0) {
      if (shadowsRendering && (entry.source.layers.mask & SHADOW_ONLY_MASK) !== 0) {
        shadowOnlyOverride = obj !== entry.source
      } else {
        continue
      }
    }
    if (isEmptyBatch(obj, view, shadowsRendering)) continue
    if (entry.alwaysUpdateMatrix) {
      obj.updateWorldMatrix(true, true)
      view.moves(obj)
    } else if (entry.isGroup) {
      if (obj.children.length === 0 && !('isMesh' in obj)) continue
      const firstChild = obj.children[0] ?? null
      if (firstChild !== entry.lastChild || obj.matrixWorldNeedsUpdate) {
        entry.lastChild = firstChild
        obj.updateWorldMatrix(true, true)
      }
      lvActive++
      if (obj.userData.linkedVisual === true && pools.draw(obj, entry.clipped)) continue
    } else if (obj === entry.source && obj.matrixWorldNeedsUpdate) {
      obj.updateWorldMatrix(true, false)
    }
    if (obj.userData.linkedTemplate === true && poolBatch(obj, entry.clipped, pools)) continue
    view.natives.add(obj)
    if (shadowOnlyOverride) {
      if (obj.castShadow) pushShadowOnly(obj, entry.clipped)
    } else {
      pushTarget(obj, entry.clipped)
      if (entry.worldBounds) {
        cullables.push({ mesh: obj, worldBounds: entry.worldBounds })
      }
    }
  }

  visitLateVisuals(slice, view, (visual) => {
    const { mask } = visual.layers
    const drawn = COLOR_LAYERS | (shadowsRendering ? SHADOW_ONLY_MASK : 0)
    if ((mask & drawn) === 0) return
    visual.updateWorldMatrix(true, true)
    lvActive++
    if (pools.draw(visual, slice.clipped)) return
    view.moves(visual)
    pushTarget(visual, slice.clipped)
  })
  return lvActive
}

/**
 * Adds shadow-casting meshes from a `shadowOnly` level slice (hidden from color passes by
 * `hideLevelsAboveSelection` / `solo`) onto `SHADOW_ONLY_LAYER` for the duration of a shadow pass.
 */
export function collectShadowOnlySliceDrawables(
  slice: BakedSlice,
  view: FrameView,
  sectionClipShadows: boolean,
  active: Object3D[],
  clippedActive: Object3D[],
  restoreMasks: { object: Object3D; mask: number }[],
  ranged: RangedMesh[],
): void {
  const pushShadowMesh = (obj: Object3D, clipped: boolean) => {
    if (!obj.castShadow) return
    restoreMasks.push({ object: obj, mask: obj.layers.mask })
    obj.layers.mask = SHADOW_ONLY_MASK
    obj.visible = true
    if (sectionClipShadows && clipped) clippedActive.push(obj)
    else active.push(obj)
  }

  if (slice.levelObj) {
    const children = slice.levelObj.children
    for (let c = 0; c < children.length; c++) {
      const child = children[c]!
      if (!isDynamicLevelChild(child) || !view.shows(child)) continue
      if (isEmptyBatch(child, view, true)) continue
      if ('isMesh' in child) pushShadowMesh(child, slice.clipped)
      else if (child.children.length > 0) {
        if (sectionClipShadows && slice.clipped) clippedActive.push(child)
        else active.push(child)
      }
    }
  }
  for (let i = 0; i < slice.bakedStatic.length; i++) {
    pushShadowMesh(slice.bakedStatic[i]!.mesh, slice.bakedStatic[i]!.clipped === true)
  }
  for (let i = 0; i < slice.bakedInstanced.length; i++) {
    pushShadowMesh(slice.bakedInstanced[i]!.mesh, slice.bakedInstanced[i]!.clipped === true)
  }
  for (let i = 0; i < slice.gatedBaked.length; i++) {
    const entry = slice.gatedBaked[i]!
    if (entry.gate && view.shows(entry.gate)) {
      pushShadowMesh(entry.mesh, entry.clipped === true)
    }
  }
  const drifted = new Map<Mesh, boolean>()
  for (const entry of slice.interiorGated) {
    if (entry.gate && !view.shows(entry.gate)) continue
    syncInteriorChunk(entry, view, true, true, drifted)
    if (entry.shadowRuns.length === 0) continue
    ranged.push(entry)
    pushShadowMesh(entry.mesh, entry.clipped === true)
  }
  for (const [source, clipped] of drifted) pushShadowMesh(source, clipped)
  for (let i = 0; i < slice.transversalGated.length; i++) {
    const entry = slice.transversalGated[i]!
    if (entry.gate && !view.shows(entry.gate)) continue
    pushShadowMesh(entry.mesh, entry.clipped === true)
  }
  for (let i = 0; i < slice.liveObjects.length; i++) {
    const entry = slice.liveObjects[i]!
    const obj = entry.object
    if (!view.shows(entry.source)) continue
    if (obj !== entry.source && drifted.has(entry.source as Mesh)) continue
    if (isEmptyBatch(obj, view, true)) continue
    if (obj !== entry.source) {
      pushShadowMesh(obj, entry.clipped)
      continue
    }
    if (!entry.isGroup && !obj.castShadow) continue
    if (sectionClipShadows && entry.clipped) clippedActive.push(obj)
    else active.push(obj)
  }
}
