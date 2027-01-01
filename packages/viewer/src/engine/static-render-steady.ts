import type { InstancedMesh, Mesh, Object3D, Scene } from 'three'
import { FRAME_SETTLE_MS, requestViewerFrame } from '../lib/frame-demand'
import { getLayoutRevision, getScopedLayoutRevision, isLayoutObserved } from '../lib/layer-pass'
import { type PageContents, pageContents } from './compiler/page-contents'
import type { DynamicLinkedVisualPool, PoolTarget } from './static-render-dynamic-consolidate'
import { awaitsRound, holdsStill } from './static-render-page-copies'
import { type PartitionedSnapshot, refreshCopies } from './static-render-slices'
import { type DynamicSource, isIntact } from './static-render-transversal'
import {
  type BakeCounts,
  hasDrifted,
  MOVING_PART,
  POSE_ROTATION_FRAMES,
  type PoolSource,
  type RangedMesh,
  type StaticRenderCensus,
  versionOf,
} from './static-render-types'

/** Any change calls for a new sync. */
const POSED = 0
/** Drawn natively from its own matrix, which only has to be brought up to date. */
const NATIVE = 1
/** Under a native draw that may animate. */
const ANIMATED = 2
/** Its pose changes nothing here. */
const FREE = 3
const POSE_SIZE = 16
/** Sources per frame that are compared in full, for the fields the per-frame check leaves out. */
const SAMPLED_SOURCES = 64
/** Bounds how long a change that nothing else notices can stay on screen. */
const MAX_STEADY_FRAMES = 90
/** Steady frames before another round of copies, and what it may add to each frame at rest. */
const COPY_AFTER_FRAMES = 4
const COPY_BUDGET_MS = 12
const MIN_UNCOPIED = 128

/** Why a frame was synced again. The syncs that only follow another refusal are `not-built`. */
export type SteadyRefusal =
  | 'shadows'
  | 'compiler-sync'
  | 'live-level'
  | 'not-built'
  | 'key-mismatch'
  | 'counts-mismatch'
  | 'layout-revision'
  | 'layout-unobserved'
  | 'pools-waiting'
  | 'max-age'
  | 'visibility'
  | 'pose'
  | 'drawn'
  | 'origin-drifted'
  | 'read-changed'
  | 'copy-not-intact'
  | 'pools-not-held'
  | 'refresh-copies'
  | 'cut-back'

export type SteadyStats = {
  steadyRefusals: Partial<Record<SteadyRefusal, number>>
  lastSteadyRefusal: SteadyRefusal | null
}

/** What a sync decides from besides the scene, and the storeys whose content it lists. */
export type SteadyScope = { key: string; storeys: readonly Object3D[] }

/** The part of a source its owner rewrites without the layout revision or its pose telling. */
type DrawnState = {
  mesh: Mesh
  geometry: Mesh['geometry']
  material: Mesh['material']
  index: Mesh['geometry']['index']
  indexVersion: number
  position: Mesh['geometry']['attributes'][string]
  positionVersion: number
  start: number
  count: number
  matrices: InstancedMesh['instanceMatrix'] | null
  matricesVersion: number
  instances: number
  page: PageContents | undefined
  pageVersion: number | undefined
}

function readDrawn(mesh: Mesh): DrawnState {
  const { geometry, material } = mesh
  const { index, drawRange } = geometry
  const position = geometry.attributes.position!
  const instanced = 'isInstancedMesh' in mesh ? (mesh as InstancedMesh) : null
  const page = pageContents(mesh)
  return {
    mesh,
    geometry,
    material,
    index,
    indexVersion: index?.version ?? 0,
    position,
    positionVersion: versionOf(position),
    start: drawRange.start,
    count: drawRange.count,
    matrices: instanced?.instanceMatrix ?? null,
    matricesVersion: instanced?.instanceMatrix.version ?? 0,
    instances: instanced?.count ?? 0,
    page,
    pageVersion: page?.version,
  }
}

/** Whether `mesh` still draws what `readDrawn` saw. Runs for every copy on every frame. */
function drawsSame(drawn: DrawnState): boolean {
  const { mesh, geometry, index, position, matrices } = drawn
  if (mesh.geometry !== geometry || mesh.material !== drawn.material) return false
  if (drawn.page?.version !== drawn.pageVersion) return false
  if (geometry.index !== index || (index && index.version !== drawn.indexVersion)) return false
  if (geometry.attributes.position !== position) return false
  if (versionOf(position) !== drawn.positionVersion) return false
  const { start, count } = geometry.drawRange
  if (start !== drawn.start || count !== drawn.count) return false
  if (!matrices) return true
  const { instanceMatrix, count: instances } = mesh as InstancedMesh
  return (
    instanceMatrix === matrices &&
    instanceMatrix.version === drawn.matricesVersion &&
    instances === drawn.instances
  )
}

/** Which view last visited an object, by its id. Even when it was shown, odd when hidden. */
let visits = new Uint32Array(1 << 16)
let lastVisit = 0

function visitOf({ id }: Object3D): number {
  if (id >= visits.length) {
    const grown = new Uint32Array(Math.max(id + 1, visits.length * 2))
    grown.set(visits)
    visits = grown
  }
  return visits[id]!
}

/**
 * What one sync decides from, so the next frame can tell whether it would decide the same. Masks,
 * shadow casting and children are left out: the layout revision announces those.
 */
export class FrameView {
  /** Objects drawn this frame, with every ancestor. */
  readonly shown: Object3D[] = []
  readonly hidden: Object3D[] = []
  readonly reads: { of: () => boolean; value: boolean }[] = []
  readonly origins = new Set<PoolSource>()
  readonly copies: DynamicSource[] = []
  /** Native draws that move, posed again on every frame. */
  readonly movers: Object3D[] = []
  /** Native draws that may start to move at any time. */
  readonly animated: Object3D[] = []
  /** Native draws that hold still, posed again when they move. */
  readonly natives = new Set<Object3D>()
  /** Of the native draws, the batched pages of the compiler. */
  readonly pages: Object3D[] = []
  uncopied = 0
  private readonly visit: number

  constructor(
    readonly scene: Scene,
    private readonly copyCandidates: WeakSet<Object3D>,
  ) {
    lastVisit += 2
    this.visit = lastVisit
  }

  shows(object: Object3D): boolean {
    const { visit } = this
    let known: Object3D | null = object
    for (; known; known = known.parent) {
      const last = visitOf(known)
      if (last === visit) break
      if (last === visit + 1) return false
      if (!known.visible) {
        visits[known.id] = visit + 1
        this.hidden.push(known)
        return false
      }
      if (known === this.scene) {
        visits[known.id] = visit
        this.shown.push(known)
        break
      }
    }
    if (!known) return false
    for (let node = object; node !== known; node = node.parent!) {
      visits[node.id] = visit
      this.shown.push(node)
    }
    return true
  }

  read(of: () => boolean): boolean {
    const value = of()
    this.reads.push({ of, value })
    return value
  }

  drifted(source: PoolSource): boolean {
    this.origins.add(source)
    return hasDrifted(source)
  }

  /** Notes a subtree that is drawn whole, because its owner may pose any part of it. */
  moves(object: Object3D): void {
    const now = MOVING_PART.test(object.name) || object.userData.dynamicPart || 'isLight' in object
    ;(now ? this.movers : this.animated).push(object)
  }

  /** Counts a native draw that the last round of copies has not seen. */
  uncopy(node: Object3D): void {
    if (pageContents(node)) this.pages.push(node)
    else if ('isMesh' in node && !this.copyCandidates.has(node)) this.uncopied++
  }
}

export type SyncedLists = Pick<PoolTarget, 'active' | 'clippedActive' | 'cullables'> & {
  ranged: RangedMesh[]
  census: StaticRenderCensus
}

/** What a list ended with. Copying its thousands of entries would be most of a steady frame. */
type Tail = { length: number; last: Object3D | undefined }

const tailOf = (list: readonly Object3D[]): Tail => ({ length: list.length, last: list.at(-1) })

/** Drops what the frame appended after `tail`, or returns false when it did more than append. */
function cutBack(list: Object3D[], { length, last }: Tail): boolean {
  if (list.length < length || list[length - 1] !== last) return false
  list.length = length
  return true
}

/** Copies the pose of `node` into `out`, or returns false when it is there already. */
function takePose(node: Object3D, out: Float64Array, at: number): boolean {
  if (!node.matrixAutoUpdate || !node.matrixWorldAutoUpdate) {
    const { elements } = node.matrixWorldAutoUpdate ? node.matrix : node.matrixWorld
    let i = 0
    while (i < POSE_SIZE && out[at + i] === elements[i]) i++
    if (i === POSE_SIZE) return false
    out.set(elements, at)
    return true
  }
  const { position: p, quaternion: q, scale: s } = node
  if (
    out[at] === p.x &&
    out[at + 1] === p.y &&
    out[at + 2] === p.z &&
    out[at + 3] === q.x &&
    out[at + 4] === q.y &&
    out[at + 5] === q.z &&
    out[at + 6] === q.w &&
    out[at + 7] === s.x &&
    out[at + 8] === s.y &&
    out[at + 9] === s.z
  ) {
    return false
  }
  p.toArray(out, at)
  q.toArray(out, at + 3)
  s.toArray(out, at + 7)
  return true
}

/**
 * Keeps the lists of the last sync while everything that sync decided from still holds.
 * Every visibility and drawn buffer is compared on every frame, so a source that is hidden,
 * replaced or rewritten changes in that same frame. Poses follow in rotation.
 */
export class SteadyFrame {
  private key: string | null = null
  private revision = -1
  private counts: BakeCounts | null = null
  private built = false
  /** Frames since the last sync, and since the layout last changed. */
  private age = 0
  private quiet = 0
  private sampled = 0
  private askedAt = Number.NEGATIVE_INFINITY
  private view: FrameView | null = null
  private nodes: Object3D[] = []
  /** Nodes from here on are inside a native draw or a pooled source, and checked in rotation. */
  private inner = 0
  private shown = new Uint8Array(0)
  private kinds = new Uint8Array(0)
  private poses = new Float64Array(0)
  private drawn: DrawnState[] = []
  private origins: PoolSource[] = []
  private roots = new Map<Object3D, Object3D>()
  /** Animated subtrees seen moving, posed on every frame from then on. */
  private restless = new Set<Object3D>()
  private active = tailOf([])
  private clippedActive = tailOf([])
  private ranged: RangedMesh[] = []
  private census: StaticRenderCensus | null = null

  clear(): void {
    this.key = null
    this.built = false
    this.view = null
    this.nodes = []
    this.drawn = []
    this.origins = []
    this.roots.clear()
    this.restless.clear()
    this.ranged = []
  }

  /** What sets this frame apart from the last sync, before anything in the scene is compared. */
  private mismatch(
    scene: Scene,
    snap: PartitionedSnapshot,
    { key, storeys }: SteadyScope,
  ): SteadyRefusal | null {
    if (!isLayoutObserved(scene)) return 'layout-unobserved'
    if (this.key === null) return 'not-built'
    if (this.key !== key) return 'key-mismatch'
    if (this.counts !== snap.counts) return 'counts-mismatch'
    return this.revision < getScopedLayoutRevision(storeys) ? 'layout-revision' : null
  }

  /**
   * Brings `out`, which still holds the previous frame, back to what the last sync left in it.
   * Returns why when this frame needs a new sync instead.
   */
  replay(
    scene: Scene,
    snap: PartitionedSnapshot,
    scope: SteadyScope,
    pools: DynamicLinkedVisualPool,
    atRest: boolean,
    out: SyncedLists,
  ): SteadyRefusal | null {
    const { built } = this
    // A sync always follows a refusal, and what `change` has overwritten must not outlive it.
    this.built = false
    const mismatch = this.mismatch(scene, snap, scope)
    if (mismatch) return mismatch
    if (!built) return 'not-built'
    if (pools.waiting > 0) return 'pools-waiting'
    if (++this.age > MAX_STEADY_FRAMES) return 'max-age'
    const change = this.change()
    if (change) return change
    if (!pools.holds(this.age % POSE_ROTATION_FRAMES)) return 'pools-not-held'
    const { movers } = this.view!
    if (++this.quiet >= COPY_AFTER_FRAMES && atRest && this.wantsRound(snap)) {
      this.keepDrawing()
      if (refreshCopies(snap, COPY_BUDGET_MS)) return 'refresh-copies'
    }
    if (!cutBack(out.active, this.active)) return 'cut-back'
    if (!cutBack(out.clippedActive, this.clippedActive)) return 'cut-back'
    this.built = true
    for (const node of movers) node.updateWorldMatrix(true, true)
    for (const node of this.restless) node.updateWorldMatrix(true, true)
    out.ranged.push(...this.ranged)
    Object.assign(out.census, this.census)
    return null
  }

  /** Enough native draws are new to the last round, or a single batched page has settled. */
  private wantsRound(snap: PartitionedSnapshot): boolean {
    const { uncopied, pages } = this.view!
    const left = Math.min(snap.uncopied ?? uncopied, uncopied)
    snap.uncopied = left
    if (snap.nextCopies !== null || uncopied >= left + MIN_UNCOPIED) return true
    return pages.some((page) => holdsStill(page) && awaitsRound(page, snap.seenPages))
  }

  /** A round takes many frames, and at rest nothing else asks for one. */
  private keepDrawing(): void {
    const now = performance.now()
    if (now - this.askedAt < FRAME_SETTLE_MS / 2) return
    this.askedAt = now
    requestViewerFrame('static-copies')
  }

  /** The first thing the last sync relied on that is no longer as it was. */
  private change(): SteadyRefusal | null {
    const { nodes, inner, shown, kinds, poses, drawn, origins } = this
    const { reads, copies } = this.view!
    for (let i = 0; i < inner; i++) {
      if (nodes[i]!.visible !== (shown[i] === 1)) return 'visibility'
    }
    for (let i = this.age % POSE_ROTATION_FRAMES; i < nodes.length; i += POSE_ROTATION_FRAMES) {
      const node = nodes[i]!
      if (kinds[i] === POSED && node.visible !== (shown[i] === 1)) return 'visibility'
      if (kinds[i] === FREE || !takePose(node, poses, i * POSE_SIZE)) continue
      if (kinds[i] === POSED) return 'pose'
      if (kinds[i] === NATIVE) node.updateWorldMatrix(true, true, true)
      else this.restless.add(this.roots.get(node)!)
    }
    for (let i = 0; i < drawn.length; i++) if (!drawsSame(drawn[i]!)) return 'drawn'
    for (let i = 0; i < origins.length; i++) if (hasDrifted(origins[i]!)) return 'origin-drifted'
    for (const { of, value } of reads) if (of() !== value) return 'read-changed'
    for (let i = Math.min(SAMPLED_SOURCES, copies.length); i > 0; i--) {
      if (!isIntact(copies[this.sampled++ % copies.length]!)) return 'copy-not-intact'
    }
    return null
  }

  /**
   * Keeps what a sync produced. A null scope marks a frame that must never be repeated. It still
   * is a sync in this layout, so the next one is the second and gets the snapshot.
   */
  record(
    scene: Scene,
    snap: PartitionedSnapshot,
    scope: SteadyScope | null,
    view: FrameView,
    pools: DynamicLinkedVisualPool,
    lists: SyncedLists,
  ): void {
    // Only a second sync in the same layout is worth the snapshot.
    const repeated = scope !== null && this.mismatch(scene, snap, scope) === null
    if (!isLayoutObserved(scene)) this.key = null
    else if (scope) this.key = scope.key
    this.counts = snap.counts
    this.revision = getLayoutRevision()
    this.built = repeated
    this.age = 0
    if (!repeated) {
      this.quiet = 0
      return
    }
    this.view = view
    this.active = tailOf(lists.active)
    this.clippedActive = tailOf(lists.clippedActive)
    this.ranged = [...lists.ranged]
    this.census = { ...lists.census }
    this.drawn = view.copies.map(({ mesh }) => readDrawn(mesh))
    // One that has drifted already draws itself, and never comes back.
    this.origins = [...view.origins].filter(({ drifted }) => !drifted)
    this.watch(view, pools)
  }

  private watch(view: FrameView, pools: DynamicLinkedVisualPool): void {
    const { shown, hidden, movers, animated, natives } = view
    const free = new Set(movers)
    this.nodes = [...shown, ...hidden]
    const { nodes, roots } = this
    this.inner = nodes.length
    roots.clear()
    for (const root of animated) {
      root.traverse((node) => {
        roots.set(node, root)
        nodes.push(node)
      })
    }
    // Kept from one sync to the next, so a part in motion never waits for its turn again.
    for (const root of this.restless) if (!animated.includes(root)) this.restless.delete(root)
    const pooled = nodes.length
    pools.watch((node) => nodes.push(node))
    const { length } = nodes
    this.shown = new Uint8Array(length)
    this.kinds = new Uint8Array(length)
    this.poses = new Float64Array(length * POSE_SIZE)
    const firstHidden = shown.length
    const firstAnimated = firstHidden + hidden.length
    for (let i = 0; i < length; i++) {
      const node = nodes[i]!
      const animates = i >= firstAnimated && i < pooled
      this.shown[i] = Number(node.visible)
      if (animates) this.kinds[i] = ANIMATED
      else if (i < pooled && (i >= firstHidden || free.has(node) || roots.has(node))) {
        this.kinds[i] = FREE
      } else if (natives.has(node)) this.kinds[i] = NATIVE
      takePose(node, this.poses, i * POSE_SIZE)
    }
  }
}
