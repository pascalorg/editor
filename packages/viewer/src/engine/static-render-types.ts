import type {
  Box3,
  BufferGeometry,
  Frustum,
  InstancedMesh,
  Light,
  LightShadow,
  Material,
  Matrix4,
  Mesh,
  Object3D,
  Scene,
} from 'three'
import { BATCHED_LAYER, POOLED_LIGHT_LAYER, SHADOW_ONLY_LAYER } from '../lib/layers'
import type {
  AttrSpec,
  CullableMesh,
  InteriorGatedChunk,
  MergeBucket,
  TransversalGate,
  TransversalGatedChunk,
} from './static-render-merge'
import type { SliceSources } from './static-render-sources'
import type { DynamicSource } from './static-render-transversal'

export type { CullableMesh, InteriorGatedChunk }
export type ShadowLight = Light & { shadow?: LightShadow; target?: Object3D }

export const COLOR_LAYERS = ~(
  (1 << BATCHED_LAYER) |
  (1 << SHADOW_ONLY_LAYER) |
  (1 << POOLED_LIGHT_LAYER)
)

/** Key of the slice that holds everything outside the storeys. */
export const ROOT_SLICE = '__root__'

export type LiveEntry = {
  object: Object3D
  source: Object3D
  isGroup: boolean
  isBatched: boolean
  alwaysUpdateMatrix: boolean
  checkLayerMask: boolean
  clipped: boolean
  transversalRoot: Object3D | null
  lastChild: Object3D | null
  worldBounds: Box3 | null
  /** Opaque meshes under a transversal `object` that also have a merged copy. */
  merged?: ReadonlyMap<Object3D, DynamicSource>
}

export type WatchedAncestor = {
  object: Object3D
  visible: boolean
  layerMask: number
  childSig: number
}

export type DisabledClip = Object3D & {
  isClippingGroup?: boolean
  enabled?: boolean
  clippingPlanes?: unknown[]
  clipShadows?: boolean
  clipIntersection?: boolean
}

export type LinkedTemplateContainer = {
  container: Object3D
  clipped: boolean
}

export type BakeCounts = {
  lastBakeMs: number
  sourceMeshesMerged: number
  sourceMeshesInstanced: number
  sourceTemplatesBaked: number
  sourceLargePassthrough: number
  sourceMultiMatSplit: number
  sourceMultiMatInstanced: number
  outputMergedMeshes: number
  outputInstancedMeshes: number
  outputGatedMeshes: number
  liveObjects: number
  liveGlass: number
  liveTransparent: number
  liveLinkedVisual: number
  liveInstanced: number
  liveBatched: number
  liveMultiMat: number
  liveCallbacks: number
  liveMaterialOther: number
  liveMatDisp: number
  liveMatPosNode: number
  liveMatGlass: number
  liveOther: number
  lights: number
  bakedVertices: number
  bakedTriangles: number
}

export type DiscoveredLevel = {
  levelId: string
  object: Object3D
  clipped: boolean
}

export type BakedSlice = {
  key: string
  levelObj: Object3D | null
  clipped: boolean
  bakedY: number
  bakedChildSig: number
  pendingBake: boolean
  hasLinkedProxy: boolean
  sectionRoot: DisabledClip | null
  islandRoot: Object3D | null
  discoveredLevels: DiscoveredLevel[]
  disabledClips: DisabledClip[]
  watchedAncestors: WatchedAncestor[]
  compilerRoots: Object3D[]
  linkedTemplateContainers: LinkedTemplateContainer[]
  bakedStatic: CullableMesh[]
  bakedInstanced: CullableMesh[]
  gatedBaked: CullableMesh[]
  interiorGated: InteriorGatedChunk[]
  transversalGates: TransversalGate[]
  transversalGated: TransversalGatedChunk[]
  liveObjects: LiveEntry[]
  lights: ShadowLight[]
  ownedGeometries: BufferGeometry[]
  proxyGeometries: BufferGeometry[]
  ownedProxies: Mesh[]
  /** Top-level children of `root` that actually contributed baked/scene content. */
  bakedTopLevelRoots: Set<Object3D>
  /** Direct children of `island-root` that actually contributed baked/scene content. */
  bakedIslandChildren: Set<Object3D>
  sources: SliceSources
  counts: BakeCounts
}

/**
 * A source that would be drawn natively without pooling. It keeps its own visibility and layer
 * mask, and goes back to its native draw for good once it no longer matches what was pooled.
 */
export type PoolSource = {
  mesh: Mesh
  geometry: BufferGeometry
  material: Material
  world: Matrix4
  instanceVersion: number
  instanceCount: number
  drifted: boolean
}

export function createPoolSource(mesh: Mesh): PoolSource {
  const inst = mesh as InstancedMesh
  return {
    mesh,
    geometry: mesh.geometry,
    material: mesh.material as Material,
    world: mesh.matrixWorld.clone(),
    instanceVersion: inst.isInstancedMesh ? inst.instanceMatrix.version : -1,
    instanceCount: inst.isInstancedMesh ? inst.count : 1,
    drifted: false,
  }
}

export function hasDrifted(source: PoolSource): boolean {
  if (source.drifted) return true
  const inst = source.mesh as InstancedMesh
  if (inst.matrixWorldNeedsUpdate) inst.updateWorldMatrix(true, false)
  source.drifted =
    inst.geometry !== source.geometry ||
    inst.material !== source.material ||
    !inst.matrixWorld.equals(source.world) ||
    (inst.isInstancedMesh === true &&
      (inst.instanceMatrix.version !== source.instanceVersion ||
        inst.count !== source.instanceCount ||
        inst.instanceColor !== null))
  return source.drifted
}

type Groups = BufferGeometry['groups']
/** Inclusive segment indices of one contiguous visible run. */
type Run = { first: number; last: number }

export const HIDDEN = 0
export const COLOR = 1
export const SHADOW = 2

/** One contiguous index range that shows and hides as a unit. */
export type MeshRange = { start: number; count: number; bounds: Box3 }

/** A merged mesh that draws any subset of its ranges without writing a GPU buffer. */
export type RangedMesh<Range extends MeshRange = MeshRange> = {
  mesh: Mesh
  segments: readonly Range[]
  states: Uint8Array
  synced: boolean
  colorRuns: Run[]
  shadowRuns: Run[]
  /** Never mutated once published: a projected render list still points at the group objects. */
  colorGroups: Groups
  shadowGroups: Groups
}

export function createRangedMesh<Range extends MeshRange>(
  mesh: Mesh,
  segments: readonly Range[],
): RangedMesh<Range> {
  // Three only reads `geometry.groups` for array materials. The array identity must stay stable:
  // the far-POM variants and the render objects are cached on it.
  mesh.material = [mesh.material as Material]
  return {
    mesh,
    segments,
    states: new Uint8Array(segments.length),
    synced: false,
    colorRuns: [],
    shadowRuns: [],
    colorGroups: [],
    shadowGroups: [],
  }
}

function runsWhere(states: Uint8Array, visible: (state: number) => boolean): Run[] {
  const runs: Run[] = []
  let open: Run | null = null
  for (let i = 0; i < states.length; i++) {
    if (!visible(states[i]!)) open = null
    else if (open) open.last = i
    else {
      open = { first: i, last: i }
      runs.push(open)
    }
  }
  return runs
}

function groupsFor(segments: readonly MeshRange[], runs: readonly Run[]): Groups {
  return runs.map(({ first, last }) => {
    const start = segments[first]!.start
    const end = segments[last]!
    return { start, count: end.start + end.count - start, materialIndex: 0 }
  })
}

/** Publishes the ranges this frame may draw. Only group objects change. */
export function publishRanges(entry: RangedMesh, stateOf: (index: number) => number): void {
  const { mesh, segments, states } = entry
  let changed = !entry.synced
  for (let i = 0; i < segments.length; i++) {
    let state = stateOf(i)
    if (state === SHADOW && !mesh.castShadow) state = HIDDEN
    if (states[i] === state) continue
    states[i] = state
    changed = true
  }
  if (changed) {
    entry.synced = true
    entry.colorRuns = runsWhere(states, (state) => state === COLOR)
    entry.shadowRuns = runsWhere(states, (state) => state !== HIDDEN)
    entry.colorGroups = groupsFor(segments, entry.colorRuns)
    entry.shadowGroups = groupsFor(segments, entry.shadowRuns)
  }
  mesh.geometry.groups = entry.colorGroups
}

/** Drops off-frustum ranges from both ends of each run, so culling never adds a draw. */
function trimRuns(
  segments: readonly MeshRange[],
  runs: readonly Run[],
  frustum: Frustum,
): Run[] | null {
  const kept: Run[] = []
  let trimmed = false
  for (const run of runs) {
    let { first, last } = run
    while (first <= last && !frustum.intersectsBox(segments[first]!.bounds)) first++
    while (last > first && !frustum.intersectsBox(segments[last]!.bounds)) last--
    if (first !== run.first || last !== run.last) trimmed = true
    if (first <= last) kept.push({ first, last })
  }
  return trimmed ? kept : null
}

/** Groups each mesh had before a pass, restored in reverse when nested passes unwind. */
export type RangedPass = Groups[]

/**
 * Points every mesh at the ranges a camera may draw. Shadow cameras are the only ones that see
 * `SHADOW_ONLY_LAYER`, so a color camera can never reach the ranges of a shadow-only storey.
 */
export function beginRangedPass(
  meshes: readonly RangedMesh[],
  cameraMask: number,
  frustum: Frustum,
  hidden: Object3D[],
): RangedPass {
  const shadow = (cameraMask & (1 << SHADOW_ONLY_LAYER)) !== 0
  return meshes.map((entry) => {
    const { mesh, segments } = entry
    const previous = mesh.geometry.groups
    const trimmed = trimRuns(segments, shadow ? entry.shadowRuns : entry.colorRuns, frustum)
    mesh.geometry.groups = trimmed
      ? groupsFor(segments, trimmed)
      : shadow
        ? entry.shadowGroups
        : entry.colorGroups
    if (mesh.visible && mesh.geometry.groups.length === 0) {
      mesh.visible = false
      hidden.push(mesh)
    }
    return previous
  })
}

export function endRangedPass(meshes: readonly RangedMesh[], previous: RangedPass): void {
  for (let i = 0; i < meshes.length; i++) meshes[i]!.mesh.geometry.groups = previous[i]!
}

/** Fallback for a candidate that ends up unpooled; bumps the counts of the slice that owns it. */
export type UnpooledFallback = (
  counts: Pick<
    BakeCounts,
    | 'sourceMeshesMerged'
    | 'sourceTemplatesBaked'
    | 'sourceLargePassthrough'
    | 'liveInstanced'
    | 'liveMaterialOther'
    | 'liveMatDisp'
  >,
) => void

export type SingleCandidate = {
  mesh: Mesh
  geometry: BufferGeometry
  material: Material
  start: number
  count: number
  fullGeometry: boolean
  attrs: AttrSpec[]
  detNegative: boolean
  layerMask: number
  clipped: boolean
  gate?: Object3D | null
  sliceKey?: string
  /** World matrix of every instance when `mesh` is an `InstancedMesh`. */
  matrices?: Matrix4[]
  /**
   * Set on sources whose vertices must never be duplicated. They pool across two or more
   * storeys, or run this to take the path they had without pooling.
   */
  unpooled?: UnpooledFallback
  /** Pool below the vertex threshold too: the fallback costs one draw per source. */
  poolSmall?: boolean
}

export type MultiMatCandidate = {
  mesh: Mesh
  geometry: BufferGeometry
  materials: Material[]
  bakeableGroups: BufferGeometry['groups']
  nonBakeableGroups: BufferGeometry['groups']
  attrs: AttrSpec[]
  detNegative: boolean
  layerMask: number
  gate: Object3D | null
  transversalRoot?: Object3D | null
  clipped: boolean
  interiorHeld: boolean
  sliceKey?: string
}

export type SharedCandidateCollector = {
  single: SingleCandidate[]
  multiMat: MultiMatCandidate[]
  pushMergeBySlice: Map<
    string,
    (
      geometry: BufferGeometry,
      material: Material,
      start: number,
      count: number,
      fullGeometry: boolean,
      matrix: Matrix4,
      detNegative: boolean,
      castShadow: boolean,
      receiveShadow: boolean,
      layerMask: number,
      renderOrder: number,
      attrs: AttrSpec[],
      gate: Object3D | null,
      transversalRoot: Object3D | null,
      clipped: boolean,
      interiorHeld: boolean,
      sourceMesh?: Object3D,
    ) => void
  >
  pushLiveBySlice: Map<
    string,
    (
      object: Object3D,
      isGroup: boolean,
      source?: Object3D,
      worldBounds?: Box3 | null,
      alwaysUpdateMatrix?: boolean,
      checkLayerMask?: boolean,
      clipped?: boolean,
      transversalRoot?: Object3D | null,
    ) => void
  >
  flushBySlice: Map<string, () => void>
  /** Merge buckets still waiting to be flushed, so cross-storey merging can claim them first. */
  bucketsBySlice: Map<string, Map<string, MergeBucket>>
}

export type BakeSliceOptions = {
  key: string
  levelObj?: Object3D | null
  clipped?: boolean
  levelShadowOnly?: boolean
  levelIdByObject?: ReadonlyMap<Object3D, string>
  /** When true, stop descending at discovered level subtrees (used for the `__root__` slice). */
  stopAtLevels?: boolean
  /** Skip scene.updateMatrixWorld(true) when the caller already updated matrices. */
  skipMatrixUpdate?: boolean
  /** Optional cross-level candidate collector for zero-copy DynamicInstancedPool sharing. */
  sharedCollector?: SharedCandidateCollector
  /** Shared set recording every source mesh already captured into baked/live/pooled output. */
  capturedSources?: WeakSet<Object3D>
  /** What the previous bake of this slice learned about its items. */
  sources?: SliceSources
}

export const versionOf = (attribute: BufferGeometry['attributes'][string]): number =>
  'data' in attribute ? attribute.data.version : attribute.version

/** Elevator parts their owner moves every frame. */
export const MOVING_PART = /^(elevator-cab$|landing-door-|cab-door-)/
/** Poses are compared in rotation, so a source that moves unannounced draws itself this late. */
export const POSE_ROTATION_FRAMES = 16

export type CrossStoreyStats = {
  crossStoreyMeshes: number
  crossStoreySegments: number
  crossStoreyColorRuns: number
  crossStoreyShadowRuns: number
  /** Sources with a merged copy, and those drawn from it last frame. */
  dynamicSourcesClaimed: number
  dynamicSourcesMerged: number
  /** Frames that submitted the lists of the frame before, because nothing they depend on changed. */
  steadyFrames: number
  livePools: number
  livePooledSources: number
}

/** What the last baked pass submitted directly. Children of native live groups are not included. */
export type StaticRenderCensus = {
  meshes: number
  lines: number
  sprites: number
  lights: number
}

export function isAttachedAndVisible(obj: Object3D, scene: Scene): boolean {
  let cur: Object3D | null = obj
  while (cur) {
    if (!cur.visible) return false
    if (cur === scene) return true
    cur = cur.parent
  }
  return false
}

export function createCandidateCollector(): SharedCandidateCollector {
  return {
    single: [],
    multiMat: [],
    pushMergeBySlice: new Map(),
    pushLiveBySlice: new Map(),
    flushBySlice: new Map(),
    bucketsBySlice: new Map(),
  }
}

export function emptyBakeCounts(): BakeCounts {
  return {
    lastBakeMs: 0,
    sourceMeshesMerged: 0,
    sourceMeshesInstanced: 0,
    sourceTemplatesBaked: 0,
    sourceLargePassthrough: 0,
    sourceMultiMatSplit: 0,
    sourceMultiMatInstanced: 0,
    outputMergedMeshes: 0,
    outputInstancedMeshes: 0,
    outputGatedMeshes: 0,
    liveObjects: 0,
    liveGlass: 0,
    liveTransparent: 0,
    liveLinkedVisual: 0,
    liveInstanced: 0,
    liveBatched: 0,
    liveMultiMat: 0,
    liveCallbacks: 0,
    liveMaterialOther: 0,
    liveMatDisp: 0,
    liveMatPosNode: 0,
    liveMatGlass: 0,
    liveOther: 0,
    lights: 0,
    bakedVertices: 0,
    bakedTriangles: 0,
  }
}

/**
 * Marker for interactive 3D editor controls (handles, gizmos, drag drafts, guides)
 * that may be portaled into baked containers (levels, buildings, sites, or nodes).
 * Never merged into static geometry; collected live on every frame with fresh world matrices.
 */
export const STATIC_RENDER_LIVE_USER_DATA = { staticRenderLive: true } as const

export function isStaticRenderLive(obj: Object3D): boolean {
  return obj.userData.staticRenderLive === true
}

/**
 * Runtime-managed batch/proxy children mounted directly onto a level `Group` by
 * `NodeBatchSystem` or `LinkedLevelSystem`. These mutate
 * visibility/index/children dynamically after bake and are scanned live from
 * `slice.levelObj.children` with zero rebakes and zero frozen bounds.
 */
export function isDynamicLevelChild(obj: Object3D): boolean {
  const ud = obj.userData
  return ud.nodeBatch === true || ud.linkedVisual === true || ud.linkedTemplate === true
}

export function isFurnitureGate(obj: Object3D): boolean {
  if ('isMesh' in obj && (obj as Mesh).isMesh) return false
  return (
    obj.userData.linkedFurnitureProxy === true || obj.parent?.userData.linkedFurnitureProxy === true
  )
}

export function isWatchedStructure(obj: Object3D): boolean {
  const kind = obj.userData.kind
  return (
    kind === 'level' ||
    kind === 'building' ||
    kind === 'site' ||
    obj.name.startsWith('compiled-storey:')
  )
}

export function computeDirectChildrenSignature(obj: Object3D): number {
  const children = obj.children
  let h = 0
  let count = 0
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!
    const ud = child.userData
    if (
      isDynamicLevelChild(child) ||
      isStaticRenderLive(child) ||
      ud.linkedLevelProxy ||
      ud.linkedFurnitureProxy ||
      ud.compilerProxy
    ) {
      continue
    }
    h = (Math.imul(h, 31) + child.id) | 0
    count++
  }
  return (Math.imul(h, 31) + count) | 0
}

export function resolveLevelObjectId(
  obj: Object3D,
  levelIdByObject?: ReadonlyMap<Object3D, string>,
): string | null {
  const mapped = levelIdByObject?.get(obj)
  if (mapped) return mapped
  if (obj.userData.kind === 'level') {
    const id = obj.userData.pascalId ?? obj.userData.nodeId ?? obj.name
    return typeof id === 'string' && id.length > 0 ? id : `level_obj_${obj.id}`
  }
  return null
}

export function dispatchObjectDispose(obj: Object3D): void {
  ;(obj as unknown as { dispatchEvent(e: { type: string }): void }).dispatchEvent({
    type: 'dispose',
  })
}
