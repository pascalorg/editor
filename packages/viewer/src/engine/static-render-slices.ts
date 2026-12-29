import type { BufferGeometry, InstancedMesh, Mesh, Object3D, Scene } from 'three'
import { carriedNode } from '../lib/carried-node'
import { geometryUploads } from './geometry-uploads'
import { bakeSlice } from './static-render-classify'
import {
  buildCopies,
  type CopyPlan,
  type CopyPlanning,
  type CrossStoreyMesh,
  disposeCrossStoreyMeshes,
  planCopies,
} from './static-render-cross-storey'
import { holdsStill, type SeenPages } from './static-render-page-copies'
import {
  type DynamicInstancedPool,
  disposeDynamicPools,
  finalizeCollectedCandidates,
} from './static-render-pools'
import { releaseAbandoned } from './static-render-reclaim'
import { liveSubtreesOf } from './static-render-released-batches'
import { releasedBatchSources, SliceSources } from './static-render-sources'
import type { DynamicSource } from './static-render-transversal'
import {
  type BakeCounts,
  type BakedSlice,
  computeDirectChildrenSignature,
  createCandidateCollector,
  type DisabledClip,
  dispatchObjectDispose,
  emptyBakeCounts,
  isAttachedAndVisible,
  isDynamicLevelChild,
  ROOT_SLICE,
  type ShadowLight,
} from './static-render-types'
import type { StaticSceneGuard } from './types'

export {
  collectShadowOnlySliceDrawables,
  collectSliceDrawables,
} from './static-render-collect'
export { isAttachedAndVisible } from './static-render-types'

export type PartitionedSnapshot = {
  root: BakedSlice
  levels: Map<string, BakedSlice>
  sharedPools: DynamicInstancedPool[]
  poolProxyGeometries: BufferGeometry[]
  crossStorey: CrossStoreyMesh[]
  dynamicSources: DynamicSource[]
  copyClaims: CopyPlan['claims']
  /** Everything the last round of copies could choose from. */
  copyCandidates: WeakSet<Object3D>
  seenPages: SeenPages
  /** Native draws the last round left behind. Only newer ones are worth another round. */
  uncopied: number | null
  /**
   * The next round of copies, while it is planned and then built. `built` leaves out those it takes
   * over.
   */
  nextCopies: { planning: CopyPlanning; plan: CopyPlan | null; built: CrossStoreyMesh[] } | null
  excludedFromPools: Set<string>
  sectionRoot: DisabledClip | null
  islandRoot: Object3D | null
  knownSceneRoots: Set<Object3D>
  knownIslandChildren: Set<Object3D>
  capturedSources: WeakSet<Object3D>
  allLights: ShadowLight[]
  counts: BakeCounts
}

export function disposeSlice(slice: BakedSlice): void {
  for (let i = 0; i < slice.bakedStatic.length; i++) {
    dispatchObjectDispose(slice.bakedStatic[i]!.mesh)
  }
  for (let i = 0; i < slice.gatedBaked.length; i++) {
    dispatchObjectDispose(slice.gatedBaked[i]!.mesh)
  }
  for (let i = 0; i < slice.interiorGated.length; i++) {
    dispatchObjectDispose(slice.interiorGated[i]!.mesh)
  }
  for (let i = 0; i < slice.transversalGated.length; i++) {
    dispatchObjectDispose(slice.transversalGated[i]!.mesh)
  }
  for (let i = 0; i < slice.ownedProxies.length; i++) {
    dispatchObjectDispose(slice.ownedProxies[i]!)
  }
  for (let i = 0; i < slice.ownedGeometries.length; i++) slice.ownedGeometries[i]!.dispose()
  for (let i = 0; i < slice.proxyGeometries.length; i++) slice.proxyGeometries[i]!.dispose()
  for (let i = 0; i < slice.bakedInstanced.length; i++) {
    const inst = slice.bakedInstanced[i]!.mesh as InstancedMesh
    dispatchObjectDispose(inst)
    inst.dispose()
  }
}

export function disposePartitionedSnapshot(snap: PartitionedSnapshot): void {
  disposeSlice(snap.root)
  for (const slice of snap.levels.values()) disposeSlice(slice)
  snap.levels.clear()
  dropNextCopies(snap)
  disposeDynamicPools(snap.sharedPools, snap.poolProxyGeometries)
  disposeCrossStoreyMeshes(snap.crossStorey)
  snap.sharedPools.length = 0
  snap.crossStorey.length = 0
  snap.dynamicSources.length = 0
  snap.copyClaims.length = 0
  snap.poolProxyGeometries.length = 0
  snap.excludedFromPools.clear()
  snap.allLights.length = 0
}

function dropNextCopies(snap: PartitionedSnapshot): void {
  disposeCrossStoreyMeshes(snap.nextCopies?.built ?? [])
  snap.nextCopies = null
}

function createPendingLevelSlice(
  levelId: string,
  levelObj: Object3D,
  clipped: boolean,
  sources = new SliceSources(),
): BakedSlice {
  return {
    key: levelId,
    levelObj,
    clipped,
    bakedY: levelObj.position.y,
    bakedChildSig: computeDirectChildrenSignature(levelObj),
    pendingBake: true,
    hasLinkedProxy: levelObj.children.some((c) => c.userData.linkedLevelProxy === true),
    sectionRoot: null,
    islandRoot: null,
    discoveredLevels: [],
    disabledClips: [],
    watchedAncestors: [],
    compilerRoots: [],
    linkedTemplateContainers: [],
    bakedStatic: [],
    bakedInstanced: [],
    gatedBaked: [],
    interiorGated: [],
    transversalGates: [],
    transversalGated: [],
    liveObjects: [],
    lights: [],
    ownedGeometries: [],
    proxyGeometries: [],
    ownedProxies: [],
    bakedTopLevelRoots: new Set(),
    bakedIslandChildren: new Set(),
    sources,
    counts: emptyBakeCounts(),
  }
}

function accumulateCounts(target: BakeCounts, src: BakeCounts): void {
  for (const key of Object.keys(target) as (keyof BakeCounts)[]) {
    if (key !== 'lastBakeMs') target[key] += src[key]
  }
}

export function recomputeSnapshotSummary(snap: PartitionedSnapshot, lastBakeMs: number): void {
  const totals = emptyBakeCounts()
  totals.lastBakeMs = Math.round(lastBakeMs * 10) / 10
  snap.allLights.length = 0
  accumulateCounts(totals, snap.root.counts)
  for (let i = 0; i < snap.root.lights.length; i++) snap.allLights.push(snap.root.lights[i]!)
  for (const slice of snap.levels.values()) {
    accumulateCounts(totals, slice.counts)
    for (let i = 0; i < slice.lights.length; i++) snap.allLights.push(slice.lights[i]!)
  }
  totals.outputInstancedMeshes += snap.sharedPools.length
  totals.outputMergedMeshes += snap.crossStorey.length
  for (const { mesh } of snap.crossStorey) {
    totals.bakedVertices += mesh.geometry.attributes.position!.count
    totals.bakedTriangles += mesh.geometry.index!.count / 3
  }
  snap.counts = totals
}

export function bakePartitionedScene(scene: Scene, guard?: StaticSceneGuard): PartitionedSnapshot {
  const t0 = performance.now()
  scene.updateMatrixWorld(true)

  const capturedSources = new WeakSet<Object3D>()
  const collector = createCandidateCollector()

  const root = bakeSlice(scene, {
    key: ROOT_SLICE,
    stopAtLevels: true,
    skipMatrixUpdate: true,
    levelIdByObject: guard?.levelIdByObject,
    sharedCollector: collector,
    capturedSources,
  })

  const sliceByKey = new Map<string, BakedSlice>([[ROOT_SLICE, root]])
  const levels = new Map<string, BakedSlice>()
  for (let i = 0; i < root.discoveredLevels.length; i++) {
    const { levelId, object, clipped } = root.discoveredLevels[i]!
    const levelShadowOnly = Boolean(guard?.shadowOnlyLevels?.has(object))
    const hasLinkedProxy = object.children.some((c) => c.userData.linkedLevelProxy === true)
    // Never statically bake hidden levels, or shadowOnly linked levels (Solo / hide-above injects
    // temporary `shadowCopies` into linked levels that would duplicate geometry on return to stacked).
    if (!object.visible || (levelShadowOnly && hasLinkedProxy)) {
      levels.set(levelId, createPendingLevelSlice(levelId, object, clipped))
      continue
    }
    const slice = bakeSlice(object, {
      key: levelId,
      levelObj: object,
      clipped,
      levelShadowOnly,
      levelIdByObject: guard?.levelIdByObject,
      skipMatrixUpdate: true,
      sharedCollector: collector,
      capturedSources,
    })
    levels.set(levelId, slice)
    sliceByKey.set(levelId, slice)
  }

  const sharedPools: DynamicInstancedPool[] = []
  const poolProxyGeometries: BufferGeometry[] = []
  const crossStorey: CrossStoreyMesh[] = []
  finalizeCollectedCandidates(collector, sliceByKey, sharedPools, poolProxyGeometries, crossStorey)
  const copies = advancePlan(planCopies(sliceByKey))!
  const built: CrossStoreyMesh[] = []
  buildCopies(copies, built)
  for (const slice of sliceByKey.values()) vouchForBaked(slice)

  const snap: PartitionedSnapshot = {
    root,
    levels,
    sharedPools,
    poolProxyGeometries,
    crossStorey,
    dynamicSources: [],
    copyClaims: [],
    copyCandidates: copies.candidates,
    seenPages: copies.seenPages,
    uncopied: 0,
    nextCopies: null,
    excludedFromPools: new Set(),
    sectionRoot: root.sectionRoot,
    islandRoot: root.islandRoot,
    knownSceneRoots: new Set(root.bakedTopLevelRoots),
    knownIslandChildren: new Set(root.bakedIslandChildren),
    capturedSources,
    allLights: [],
    counts: emptyBakeCounts(),
  }
  useCopies(snap, copies, built)
  recomputeSnapshotSummary(snap, performance.now() - t0)
  const uploads = geometryUploads(scene)
  for (const slice of sliceByKey.values())
    for (const mesh of bakedMeshes(slice)) uploads?.offer(mesh)
  for (const { mesh } of snap.crossStorey) uploads?.offer(mesh)
  return snap
}

/** Lets the refresh of these draws be skipped without comparing their buffers. */
function vouchForBaked({ bakedStatic, bakedInstanced, gatedBaked, interiorGated }: BakedSlice) {
  for (const { mesh } of [...bakedStatic, ...bakedInstanced, ...gatedBaked, ...interiorGated]) {
    mesh.userData.staticBakedMesh = true
  }
}

function* bakedMeshes({ bakedStatic, gatedBaked, interiorGated, transversalGated }: BakedSlice) {
  for (const list of [bakedStatic, gatedBaked, interiorGated, transversalGated])
    for (const { mesh } of list) yield mesh as Mesh
}

function useCopies(snap: PartitionedSnapshot, plan: CopyPlan, built: CrossStoreyMesh[]): void {
  const kept = new Set(plan.kept)
  disposeCrossStoreyMeshes(snap.crossStorey.filter((mesh) => mesh.dynamic && !kept.has(mesh)))
  const shared = snap.crossStorey.filter(({ dynamic }) => !dynamic)
  snap.crossStorey = [...shared, ...plan.kept, ...built]
  for (const { liveObjects } of [snap.root, ...snap.levels.values()]) {
    for (const entry of liveObjects) entry.merged = plan.merged.get(entry)
  }
  snap.dynamicSources = plan.sources
  snap.copyClaims = plan.claims
  snap.copyCandidates = plan.candidates
  snap.seenPages = plan.seenPages
}

/** Works for about `budgetMs`. Returns the plan once it is complete. */
function advancePlan(planning: CopyPlanning, budgetMs = Infinity): CopyPlan | null {
  const start = performance.now()
  for (;;) {
    const step = planning.next()
    if (step.done) return step.value
    if (performance.now() - start >= budgetMs) return null
  }
}

/**
 * Chooses the copied sources again among what is mounted now. A storey display slices its
 * transversals, and the compiler replaces its pages, after the bake has copied what they were.
 * Each call works for about `budgetMs`. The last one swaps the copies and returns true.
 */
export function refreshCopies(snap: PartitionedSnapshot, budgetMs: number): boolean {
  if (!snap.nextCopies) {
    const slices = new Map<string, BakedSlice>([[ROOT_SLICE, snap.root], ...snap.levels])
    const planning = planCopies(slices, snap.copyClaims, snap.crossStorey, holdsStill)
    snap.nextCopies = { planning, plan: null, built: [] }
  }
  const { planning, plan, built } = snap.nextCopies
  if (!plan) {
    snap.nextCopies.plan = advancePlan(planning, budgetMs)
    return false
  }
  if (!buildCopies(plan, built, budgetMs)) return false
  snap.nextCopies = null
  useCopies(snap, plan, built)
  snap.uncopied = null
  recomputeSnapshotSummary(snap, snap.counts.lastBakeMs)
  return true
}

export function rebakeLevelSlice(
  snap: PartitionedSnapshot,
  scene: Scene,
  levelId: string,
  guard?: StaticSceneGuard,
): boolean {
  const prev = snap.levels.get(levelId)
  if (!prev || !prev.levelObj) return false
  dropNextCopies(snap)
  if (!snap.excludedFromPools.has(levelId)) {
    snap.excludedFromPools.add(levelId)
    releaseAbandoned(snap)
  }
  const sources = prev.sources.successor(releasedBatchSources(scene))
  const levelShadowOnly = Boolean(guard?.shadowOnlyLevels?.has(prev.levelObj))
  const hasLinkedProxy = prev.levelObj.children.some((c) => c.userData.linkedLevelProxy === true)
  if (!isAttachedAndVisible(prev.levelObj, scene) || (levelShadowOnly && hasLinkedProxy)) {
    disposeSlice(prev)
    snap.levels.set(levelId, createPendingLevelSlice(levelId, prev.levelObj, prev.clipped, sources))
    recomputeSnapshotSummary(snap, 0)
    return true
  }
  const t0 = performance.now()
  prev.levelObj.updateWorldMatrix(true, true)
  const next = bakeSlice(prev.levelObj, {
    key: levelId,
    levelObj: prev.levelObj,
    clipped: prev.clipped,
    levelShadowOnly,
    levelIdByObject: guard?.levelIdByObject,
    skipMatrixUpdate: true,
    capturedSources: snap.capturedSources,
    sources,
  })
  vouchForBaked(next)
  disposeSlice(prev)
  snap.levels.set(levelId, next)
  for (const mesh of bakedMeshes(next)) geometryUploads(scene)?.offer(mesh)
  recomputeSnapshotSummary(snap, performance.now() - t0)
  return true
}

/**
 * Whether `slice` holds the car that is driven without drawing it where it goes: it was baked
 * before the car had its model, or while it was still parked.
 */
function missesCarried(slice: BakedSlice, scene: Scene): boolean {
  const object = carriedNode()?.object
  if (!object || !isAttachedAndVisible(object, scene)) return false
  const live = liveSubtreesOf(slice)
  for (let at: Object3D | null = object; at && at !== scene; at = at.parent) {
    if (live.has(at) || isDynamicLevelChild(at)) return false
    if (at === slice.levelObj) return true
    if (slice.discoveredLevels.some((level) => level.object === at)) return false
  }
  return !slice.levelObj
}

export function isSliceStale(slice: BakedSlice, scene: Scene, allowReplaced = false): boolean {
  for (let i = 0; i < slice.disabledClips.length; i++) {
    const c = slice.disabledClips[i]!
    if (c.enabled && c.clippingPlanes?.length) return true
  }
  for (let i = 0; i < slice.watchedAncestors.length; i++) {
    const w = slice.watchedAncestors[i]!
    if (
      w.object.visible !== w.visible ||
      w.object.layers.mask !== w.layerMask ||
      computeDirectChildrenSignature(w.object) !== w.childSig ||
      (w.visible && !isAttachedAndVisible(w.object, scene))
    ) {
      return true
    }
  }
  // A walk puts another sun in place: shadows are only asked of the lights a slice knows.
  for (let i = 0; i < slice.lights.length; i++) if (!slice.lights[i]!.parent) return true
  return missesCarried(slice, scene) || slice.sources.isStale(allowReplaced)
}
