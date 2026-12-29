'use client'

import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  getRegistryVersion,
  isCaptureSessionOn,
  nodeRegistry,
  sceneRegistry,
  subscribeItemPlayback,
  useDrawnOverrides,
  useDrawnTransforms,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import {
  canFilterIsolationBatches,
  createBatchSettleWindow,
  familyForNode,
  getDistanceCullRevision,
  getPendingWallCount,
  hasActiveLegacyIntentFollowerPreview,
  hasDistanceCulledNodes,
  isDistanceCulledNode,
  isDistanceCullTransientToggle,
  isIsolationActive,
  isLegacyIntentFollowerPreviewActive,
  isNodeRevealing,
  levelVisibilityKey,
  liveFrameNodes,
  lod0Locked,
  pendingPerfWork,
  pendingSceneWork,
  publishPerfBatchStats,
  registerMaterialCacheCleanup,
  registerVisualOwner,
  subscribeDistanceCullChanges,
  subscribeLegacyIntentFollowerPreview,
  subscribeNodeGeometryRebuilds,
  temporarilyShowHeld,
  useViewer,
  useViewerEngine,
  xrayActive,
} from '@pascal-app/viewer'
import { isCameraMoving } from '@pascal-app/viewer/engine'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { type Camera, type Mesh, type Object3D, Quaternion, Vector3 } from 'three'
import { isSlotPaintPreviewActive, subscribeSlotPaintPreviews } from '../slot-paint'
import {
  addBatchableDescendants,
  addCompositeAncestors,
  batchableConfig,
  collectBatchCandidate,
  collectTintedNodes,
  compositeDescendantsBusy,
  getBatchableNodeIds,
  hideBatchedNode,
  hostsBusy,
  revealAllBatchedHolds,
  revealBatchedNode,
  syncBatchedMeshHolds,
} from './candidates'
import { CoarseItems, type CoarseItemsView } from './coarse-items'
import { type BatchUploads, batchUploads } from './gpu-uploads'
import {
  impliedBatchable,
  impliedChanges,
  resetImplied,
  sweepMergedMaterials,
  unwatchImplied,
  watchImplied,
} from './implied'
import { leftoversToReoffer } from './leftovers'
import { nodeBatchState } from './node-state'
import { PacedJoin, RESTING_BYTES } from './paced-join'
import { createBatchProbe } from './probe'
import { subscribeBatchReleases } from './release'
import { NodeBatchStore } from './store'
import {
  type BatchCandidate,
  type BatchEntry,
  MIN_BATCH_ENTRIES,
  NODE_BATCH_SETTLE_MS,
} from './types'
import { orderedLevels, type BatchEngine as WavesBatchEngine, waveBytes } from './waves'

const store = new NodeBatchStore(
  (levelId: string) => sceneRegistry.nodes.get(levelId) as Object3D | undefined,
)
/** The level being joined over several frames, when the renderer can copy ahead of a draw. */
const paced = new PacedJoin(store)

// Capture dirty marks before priority 2 consumes them. Verify packed copies at priority 5.
const dirtyCheckNodes = new Set<string>()
// A mark is new work only when it first appears, its node changes, or a system consumes it.
const observedDirtyNodes = new Map<AnyNodeId, AnyNode>()
/** Unconditional releases from interactions, rebuild notifications and composite-host cascades. */
const forcedChangedNodes = new Set<string>()
/** `nodeBatchState` of each node when it joined its batch. */
const nodeStateByNode = new Map<string, string>()

/** Scene containers: their children are organised under them, not carried by them. */
const CONTAINER_TYPES = new Set(['level', 'building', 'site'])
const pendingSurfaceLevels = new Set<string>()
const staleNodes = new Set<string>()
// A material bucket may take only some meshes of a node. Keep the exact split
// for outline returns, dirty checks and later offers of the still-live meshes.
const partialNodes = new Map<
  string,
  {
    packed: BatchCandidate['entries']
    loose: BatchCandidate['entries']
  }
>()
// The level of each node whose undersized bucket is offered again when a missing peer arrives.
const leftoverNodes = new Map<string, string>()
/** Last frame's batchable ids, for the add/remove diff below. */
let previousInputs: readonly unknown[] | undefined
let knownNodeIds: ReadonlySet<string> | null = null
// Probe-only counters (?perf sessions read them via __itemBatch).
const waveDebug = { runs: 0, stale: 0, candidates: 0, joined: 0, nullCandidates: 0 }
// Only finite startup work may hold SceneReadyTracker. The document id
// survives pointer movement, which can invalidate the wall hydration token.
const pendingStartup = pendingSceneWork('initial-node-batches')
const HYDRATION_STALL_MS = 15_000
// Failed collections are not work until a mount or geometry revision can change the result.
const missed = new Set<string>()
// Empty groups can acquire children without a mount. Null watches a model or its host instead.
const unresolved = new Map<string, Object3D | null>()
function modelLoading(id: string) {
  const node = useScene.getState().nodes[id as AnyNodeId]
  const config = batchableConfig(node)
  if (!node || node.visible === false || !config?.settled || config.excluded?.(node)) return false
  const data = sceneRegistry.nodes.get(id)?.userData
  // The compiler already draws a node it took over, and no model will ever settle under its stand-in.
  return !data?.compilerStandIn && !(data && config.settled(data))
}
let hydration: {
  token: object
  deadline: number
  previousPending: number
  coarse: CoarseItems
  published: boolean
} | null = null

// Walk updates the pose without setting cameraDragging. Sample after its
// controller, ignoring subpixel jitter in the projection's translation.
const cameraPosition = new Vector3()
const cameraRotation = new Quaternion()
let lastCamera: Camera | undefined
let projectionScale = 0
let motionUntil = 0

function cameraInMotion(camera?: Camera) {
  const now = performance.now()
  let moving = useViewer.getState().cameraDragging || isCameraMoving()
  if (camera) {
    const scale = camera.projectionMatrix.elements[5]
    moving ||=
      lastCamera !== undefined &&
      (lastCamera !== camera ||
        camera.position.distanceToSquared(cameraPosition) > 1e-10 ||
        camera.quaternion.angleTo(cameraRotation) > 1e-5 ||
        scale !== projectionScale)
    lastCamera = camera
    cameraPosition.copy(camera.position)
    cameraRotation.copy(camera.quaternion)
    projectionScale = scale
  }
  if (moving) motionUntil = now + NODE_BATCH_SETTLE_MS
  return now < motionUntil
}

let lastNodeChangeAtMs = 0
/** Frames since the last change. A frame longer than the quiet window would otherwise pass for rest. */
let quietFrames = 0
const QUIET_FRAMES = 3
let batchingSuspended = false
let lastLevelVisibility: string | undefined

type AppearanceInputs = {
  shading: unknown
  textures: unknown
  colorPreset: unknown
  sceneTheme: unknown
  materials: Record<string, unknown> | null
}

const lastAppearance: AppearanceInputs = {
  shading: undefined,
  textures: undefined,
  colorPreset: undefined,
  sceneTheme: undefined,
  materials: null,
}

/** Scene materials added, removed or replaced since the last frame. */
function changedSceneMaterials(): ReadonlySet<string> | null {
  const materials = useScene.getState().materials as Record<string, unknown>
  const previous = lastAppearance.materials
  if (previous === materials) return null
  lastAppearance.materials = materials
  const changed = new Set<string>()
  for (const id of Object.keys({ ...previous, ...materials })) {
    if (previous?.[id] !== materials[id]) changed.add(id)
  }
  return changed.size > 0 ? changed : null
}

/**
 * Whether an edit to the `changed` scene materials can repaint this node's meshes behind its
 * batch copy. An item publishes the materials its model resolves. A kind drawn by `def.geometry`
 * alone repaints in a rebuild, which re-checks the copy itself. Every other kind swaps
 * materials from its renderer, out of sight from here, so it always stands down.
 */
function repaintedBySceneMaterials(
  node: AnyNode | undefined,
  changed: ReadonlySet<string>,
): boolean {
  if (!node) return false
  const published = sceneRegistry.nodes.get(node.id)?.userData.sceneMaterialIds
  if (Array.isArray(published)) return published.some((id) => changed.has(id))
  const definition = nodeRegistry.forNode(node)
  return !definition?.geometry || definition.renderer !== undefined
}

// These re-resolve every batched node's materials without marking a node
// (per-node paint goes through `node.slots` → a dirty mark).
function appearanceChanged(): boolean {
  const viewer = useViewer.getState()
  if (
    lastAppearance.shading === viewer.shading &&
    lastAppearance.textures === viewer.textures &&
    lastAppearance.colorPreset === viewer.colorPreset &&
    lastAppearance.sceneTheme === viewer.sceneTheme
  ) {
    return false
  }
  lastAppearance.shading = viewer.shading
  lastAppearance.textures = viewer.textures
  lastAppearance.colorPreset = viewer.colorPreset
  lastAppearance.sceneTheme = viewer.sceneTheme
  return true
}

export function resetNodeBatchState() {
  resetImplied()
  settleWindow.drained()
  visibilityFamily = undefined
  visibilityNodes = undefined
  visibilityCullRevision = -1
  releaseAll()
  dirtyCheckNodes.clear()
  observedDirtyNodes.clear()
  forcedChangedNodes.clear()
  nodeStateByNode.clear()
  pendingSurfaceLevels.clear()
  staleNodes.clear()
  missed.clear()
  unresolved.clear()
  partialNodes.clear()
  leftoverNodes.clear()
  previousInputs = undefined
  knownNodeIds = null
  hydration = null
  pendingStartup.set(false)
  pendingBatch.set(false)
  lastCamera = undefined
  motionUntil = 0
  lastNodeChangeAtMs = 0
  quietFrames = 0
  batchingSuspended = false
  activeCaptures = 0
  fullCaptureActive = false
  lastLevelVisibility = undefined
  lastAppearance.shading = undefined
  lastAppearance.textures = undefined
  lastAppearance.colorPreset = undefined
  lastAppearance.sceneTheme = undefined
  lastAppearance.materials = null
}

// Membership truth for the ?perf panel's `batch` row — the panel cannot read
// this package's store itself, and the per-pass multi-draw counters flip
// between shadow/main/outline cameras.
function publishBatchStats() {
  const stats = store.stats()
  publishPerfBatchStats({
    items: stats.nodes,
    instances: stats.instances,
    containers: stats.batches,
    releases: stats.releases,
    joins: stats.joins,
    geometryReplacements: stats.geometryReplacements,
    overflowRebuilds: stats.overflowRebuilds,
    geometryBytesCopied: stats.geometryBytesCopied,
  })
}

// Hovering a host also outlines the parts it carries.
const walkOutlines = new Set<string>()

function releaseNode(nodeId: string) {
  paced.cancel(nodeId)
  walkOutlines.delete(nodeId)
  unwatchImplied(nodeId)
  partialNodes.delete(nodeId)
  leftoverNodes.delete(nodeId)
  nodeStateByNode.delete(nodeId)
  store.release(nodeId)
  revealBatchedNode(nodeId)
}

/** The nodes of an unfinished wave still draw themselves: offer them again. */
function dropPacedWave() {
  for (const nodeId of paced.abort()) staleNodes.add(nodeId)
}

function releaseAll() {
  dropPacedWave()
  for (const nodeId of [...store.nodeIds()]) releaseNode(nodeId)
  store.disposeAll()
  // Tracked refs can go stale when a system rebuilt a batched node's meshes;
  // the sweep guarantees nothing stays draw-hidden after a full stand-down.
  revealAllBatchedHolds()
}

let visibilityFamily: string | null | undefined
let visibilityNodes: unknown
let visibilityCullRevision = -1

function buildBatchVisibilityPredicate(
  family: string | null,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  culling: boolean,
): ((id: string) => boolean) | null {
  if (family === null && !culling && !walkOutlines.size) return null
  return (id) => {
    if (walkOutlines.has(id)) return false
    if (culling && isDistanceCulledNode(id)) return false
    if (family !== null) {
      const node = nodes[id as AnyNodeId]
      const nodeFamily = node && familyForNode(node)
      return nodeFamily === undefined || nodeFamily === family
    }
    return true
  }
}

export function getNodeBatchStats() {
  return store.stats()
}

function applyEyeVisibility(changedIds: Iterable<string>) {
  const viewer = useViewer.getState()
  const nodes = liveFrameNodes()
  const family = xrayActive(viewer) ? viewer.xrayFamily : null
  if (family !== visibilityFamily || (family !== null && nodes !== visibilityNodes)) {
    updateBatchVisibility()
    return
  }
  const culling = hasDistanceCulledNodes()
  visibilityCullRevision = getDistanceCullRevision()
  store.setNodeVisibility(changedIds, buildBatchVisibilityPredicate(family, nodes, culling), {
    preserveBatchVersion: true,
  })
}

function updateBatchVisibility() {
  const viewer = useViewer.getState()
  const nodes = liveFrameNodes()
  const family = xrayActive(viewer) ? viewer.xrayFamily : null
  const cullRevision = getDistanceCullRevision()
  const sameFamily = family === visibilityFamily && (family === null || nodes === visibilityNodes)
  if (sameFamily && cullRevision === visibilityCullRevision) return
  visibilityFamily = family
  visibilityNodes = nodes
  visibilityCullRevision = cullRevision
  const culling = hasDistanceCulledNodes()
  store.setVisibility(buildBatchVisibilityPredicate(family, nodes, culling), {
    preserveBatchVersion: sameFamily,
  })
}

/** A gesture or release on a host moves what it carries too. */
function carriedBatchables(nodeId: string): Set<string> {
  const nodes = liveFrameNodes()
  const ids = new Set<string>()
  if (batchableConfig(nodes[nodeId as AnyNodeId]) || store.has(nodeId)) ids.add(nodeId)
  addBatchableDescendants(nodeId, nodes, ids)
  addCompositeAncestors(nodeId, nodes, ids)
  return ids
}

export function subscribeBatchInteractions(invalidate: () => void): () => void {
  const changed = (nodeId: string) => {
    const ids = carriedBatchables(nodeId)
    if (ids.size === 0) return
    for (const id of ids) {
      releaseNode(id)
      forcedChangedNodes.add(id)
    }
    invalidate()
  }
  // The viewport draws at priority 1, before the priority-5 join/release pass.
  const unsubscribeFamily = useViewer.subscribe((state, previous) => {
    const family = xrayActive(state) ? state.xrayFamily : null
    if (family !== (xrayActive(previous) ? previous.xrayFamily : null)) {
      updateBatchVisibility()
      invalidate()
    } else if (
      state.selection.selectedIds !== previous.selection.selectedIds ||
      state.previewSelectedIds !== previous.previewSelectedIds ||
      state.externalSelectedIds !== previous.externalSelectedIds ||
      state.hoveredId !== previous.hoveredId
    ) {
      // What tints a node changed: a node deferred for its tint may batch again.
      invalidate()
    }
  })
  const unsubscribeTransforms = useDrawnTransforms.subscribe((state, previous) => {
    for (const nodeId of state.transforms.keys()) {
      if (!previous.transforms.has(nodeId)) changed(nodeId)
    }
    for (const nodeId of previous.transforms.keys()) {
      if (!state.transforms.has(nodeId)) changed(nodeId)
    }
  })
  // A live override on a host tints what it carries; its end may batch them again.
  const unsubscribeOverrides = useDrawnOverrides.subscribe((state, previous) => {
    if (state.overrides !== previous.overrides) invalidate()
  })
  const unsubscribePreviews = subscribeSlotPaintPreviews(changed)
  const unsubscribeFollowerPreviews = subscribeLegacyIntentFollowerPreview((nodeId, active) => {
    if (active) {
      changed(nodeId)
      return
    }
    for (const id of carriedBatchables(nodeId)) staleNodes.add(id)
    invalidate()
  })
  const unsubscribePlayback = subscribeItemPlayback(changed)
  const unsubscribeReleases = subscribeBatchReleases(changed)
  const unsubscribeRebuilds = subscribeNodeGeometryRebuilds(changed)
  const unsubscribeDistanceCull = subscribeDistanceCullChanges((changedIds) => {
    const transient = isDistanceCullTransientToggle()
    applyEyeVisibility(changedIds)
    if (!transient) invalidate()
  })
  const unsubscribeMaterials = registerMaterialCacheCleanup(() => {
    releaseAll()
    for (const nodeId of getBatchableNodeIds()) forcedChangedNodes.add(nodeId)
    invalidate()
  })
  return () => {
    unsubscribeFamily()
    unsubscribeTransforms()
    unsubscribeOverrides()
    unsubscribePreviews()
    unsubscribeFollowerPreviews()
    unsubscribePlayback()
    unsubscribeReleases()
    unsubscribeRebuilds()
    unsubscribeDistanceCull()
    unsubscribeMaterials()
  }
}

export function captureChangedNodes() {
  const { dirtyNodes: dirty, hydrationToken } = useScene.getState()
  // The initial registry diff already offers every source. There are no holds to release yet.
  if (!dirty.size || (hydrationToken && !knownNodeIds)) return
  const nodes = liveFrameNodes()
  for (const id of dirty) {
    const node = nodes[id]
    if (!node || observedDirtyNodes.get(id) === node) continue
    observedDirtyNodes.set(id, node)
    if (batchableConfig(node)) dirtyCheckNodes.add(id as string)
    // The host edit may move what it carries in level space; their own marks may never come. A
    // level, building or site carries nothing that way: its child list is bookkeeping (it changes
    // whenever furniture is re-parented), and cascading from it released the whole floor.
    if (!CONTAINER_TYPES.has(node.type))
      addBatchableDescendants(id as string, nodes, dirtyCheckNodes)
    addCompositeAncestors(id as string, nodes, forcedChangedNodes)
  }
}

const pendingBatch = pendingPerfWork('node-batches')

type BatchEngine = WavesBatchEngine & CoarseItemsView

export function runBatchFrame(
  invalidate: () => void,
  wakeRef: { current: ReturnType<typeof setTimeout> | null },
  camera?: Camera,
  engine?: BatchEngine | null,
  renderer?: unknown,
) {
  let succeeded = false
  try {
    const uploads = engine?.frameBudget ? batchUploads(renderer) : null
    runBatchFrameImpl(invalidate, wakeRef, cameraInMotion(camera), engine, uploads)
    succeeded = true
  } finally {
    pendingStartup.set(
      succeeded &&
        !batchingSuspended &&
        !fullCaptureActive &&
        !lod0Locked() &&
        !isCaptureSessionOn() &&
        hydration !== null &&
        !hydration.published &&
        performance.now() < hydration.deadline,
    )
    // Event-deferred sources (including a stranded dirty mark) have no
    // scheduled work. A perf hold would keep a demand loop running forever.
    pendingBatch.set(
      succeeded &&
        !batchingSuspended &&
        (wakeRef.current !== null || pendingSurfaceLevels.size > 0),
    )
  }
}

const settleWindow = createBatchSettleWindow(NODE_BATCH_SETTLE_MS)

// `after-capture` names no capture, so the ones in flight are counted: sources a full capture
// handed back rejoin only when the last of them ends, whatever order they end in.
let activeCaptures = 0
let fullCaptureActive = false

function batchSettleMs(): number {
  return settleWindow.delay(
    useViewer.getState().inputDragging ||
      useDrawnOverrides.getState().overrides.size > 0 ||
      useDrawnTransforms.getState().transforms.size > 0 ||
      hasActiveLegacyIntentFollowerPreview(),
  )
}

function runBatchFrameImpl(
  invalidate: () => void,
  wakeRef: { current: ReturnType<typeof setTimeout> | null },
  moving: boolean,
  engine?: BatchEngine | null,
  uploads?: BatchUploads | null,
) {
  // A frame consumes the previous wake, even when only event-deferred nodes remain.
  if (wakeRef.current) clearTimeout(wakeRef.current)
  wakeRef.current = null
  if (lod0Locked() || isCaptureSessionOn() || fullCaptureActive) return
  batchFrame(invalidate, wakeRef, moving ? 'moving' : 'idle', engine, uploads)
}

type BatchPhase = 'idle' | 'moving' | 'capture'

function batchFrame(
  invalidate: () => void,
  wakeRef: { current: ReturnType<typeof setTimeout> | null },
  phase: BatchPhase,
  engine?: BatchEngine | null,
  uploads?: BatchUploads | null,
) {
  const joins = phase === 'idle'
  try {
    processBatchFrame(invalidate, wakeRef, phase, engine, uploads)
  } finally {
    updateBatchVisibility()
    const budget = engine?.frameBudget
    const compacted =
      uploads && budget
        ? (mesh: Mesh) => {
            budget.chargeBytes(uploads.upload(mesh, mesh.geometry, Infinity, true).bytes)
            return RESTING_BYTES - budget.spentBytes
          }
        : undefined
    const compactionPending = store.flushReleases(
      performance.now(),
      joins && !(compacted && budget && budget.spentBytes >= RESTING_BYTES),
      compacted,
    )
    const settleMs = batchSettleMs()
    const emptyPending = store.pruneEmpty(
      performance.now(),
      pendingSurfaceLevels,
      staleNodes.size > 0 ? lastNodeChangeAtMs + Math.max(20, settleMs) : 0,
      settleMs,
      paced.active ? new Set([...staleNodes, ...paced.nodeIds()]) : staleNodes,
    )
    // A commit can precede its worker results. Keep its fast window until the walls that
    // trim surfaces drain too, even if no stale batch member has arrived yet.
    const scene = useScene.getState()
    if (!scene.dirtyNodes.size && !getPendingWallCount()) {
      if (!emptyPending && !staleNodes.size && !paced.active && !pendingSurfaceLevels.size)
        settleWindow.drained()
      // Release even on a stable frame when the last producer finished after publication.
      if (hydration?.published && scene.hydrationToken === hydration.token)
        scene.invalidateHydration()
    }
    // A demand loop may stop on the very last moving frame. Wake once
    // after rest, including for a deletion with no stale sources to rejoin.
    const waitingForRest =
      (phase !== 'idle' && paced.active) ||
      (phase === 'moving' && (staleNodes.size > 0 || compactionPending))
    const waitingForRoom = joins && compactionPending
    if ((emptyPending || waitingForRest || waitingForRoom) && !wakeRef.current) {
      wakeRef.current = setTimeout(
        () => {
          wakeRef.current = null
          invalidate()
        },
        waitingForRoom ? 0 : (waitingForRest ? NODE_BATCH_SETTLE_MS : settleMs) + 20,
      )
    }
    publishBatchStats()
  }
}

// A cold join or dirty check can land after the eye has already hidden the
// source. Read its authored layers, then restore the eye mask before publishing.
function collectForBatch(nodeId: string, joined = false) {
  const root = isDistanceCulledNode(nodeId) && sceneRegistry.nodes.get(nodeId)
  const restore = root
    ? temporarilyShowHeld(root, joined ? ['distance-cull', 'batched'] : ['distance-cull'])
    : undefined
  try {
    return collectBatchCandidate(nodeId, { ignoreBatchedHold: joined })
  } finally {
    restore?.()
  }
}

/** Leaves the packed entries in the candidate and returns those of the meshes that stayed loose. */
function takeLoose(candidate: BatchCandidate, loose: BatchCandidate['entries']) {
  const meshes = new Set(loose.map(({ mesh }) => mesh))
  const taken = candidate.entries.filter(({ mesh }) => meshes.has(mesh))
  candidate.entries = candidate.entries.filter(({ mesh }) => !meshes.has(mesh))
  return taken
}

function syncPackedNode(nodeId: string) {
  const candidate = collectForBatch(nodeId, true)
  if (!candidate) return null
  const partial = partialNodes.get(nodeId)
  const loose = partial ? takeLoose(candidate, partial.loose) : []
  const result = store.syncUnchangedNode(nodeId, candidate)
  if (result === 'changed') return null
  if (partial) {
    partial.packed = candidate.entries
    partial.loose = partial.loose.map((old) => {
      const now = loose.find((e) => e.mesh === old.mesh && e.partIndex === old.partIndex) ?? old
      // Its new material may be the one of a batch.
      if (now.material !== old.material) staleNodes.add(nodeId)
      return now
    })
  }
  if (result === 'mesh-refs-changed' && !walkOutlines.has(nodeId)) syncBatchedMeshHolds(candidate)
  return candidate
}

/** Hides the sources that the batches now draw. Returns levels with newly unmatched nodes. */
function publishJoined(
  candidates: readonly BatchCandidate[],
  joined: readonly BatchEntry[],
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  now: number,
): Set<string> {
  waveDebug.candidates = candidates.length
  waveDebug.joined = joined.length
  const joinedByNode = new Map<string, BatchEntry[]>()
  for (const entry of joined) {
    const bucket = joinedByNode.get(entry.nodeId)
    if (bucket) bucket.push(entry)
    else joinedByNode.set(entry.nodeId, [entry])
  }
  const unmatchedLevels = new Set<string>()
  for (const candidate of candidates) {
    if (!joinedByNode.has(candidate.nodeId) && !store.has(candidate.nodeId)) {
      if (!leftoverNodes.has(candidate.nodeId)) unmatchedLevels.add(candidate.levelId)
      leftoverNodes.set(candidate.nodeId, candidate.levelId)
    }
  }
  for (const candidate of candidates) {
    const joinedEntries = joinedByNode.get(candidate.nodeId)
    if (!joinedEntries) continue
    leftoverNodes.delete(candidate.nodeId)
    const previous = partialNodes.get(candidate.nodeId)
    const packed = previous ? previous.packed.concat(joinedEntries) : joinedEntries
    hideBatchedNode({
      nodeId: candidate.nodeId,
      levelId: candidate.levelId,
      entries: packed,
    })
    nodeStateByNode.set(candidate.nodeId, nodeBatchState(nodes[candidate.nodeId as AnyNodeId]))
    const joinedNode = nodes[candidate.nodeId as AnyNodeId]
    if (joinedNode && batchableConfig(joinedNode) === impliedBatchable)
      watchImplied(joinedNode, packed, now)
    if (joinedEntries.length < candidate.entries.length) {
      const meshes = new Set(joinedEntries.map(({ mesh }) => mesh))
      const loose = candidate.entries.filter(({ mesh }) => !meshes.has(mesh))
      partialNodes.set(candidate.nodeId, { packed, loose })
    } else partialNodes.delete(candidate.nodeId)
  }
  // A wave still in flight borrows merged materials that nothing watches yet.
  if (!paced.active) sweepMergedMaterials()
  return unmatchedLevels
}

/**
 * A new leftover may be the bucket-mate its peers were missing: offer only loose nodes on levels
 * that gained a new peer in this wave.
 */
function reofferLeftovers(
  unmatchedLevels: ReadonlySet<string>,
  candidates: readonly BatchCandidate[],
): string[] {
  const loose = new Map(leftoverNodes)
  for (const [nodeId, { packed }] of partialNodes) loose.set(nodeId, packed[0]!.levelId)
  const reoffered = leftoversToReoffer(unmatchedLevels, candidates, loose)
  for (const nodeId of reoffered) staleNodes.add(nodeId)
  return reoffered
}

function processBatchFrame(
  invalidate: () => void,
  wakeRef: { current: ReturnType<typeof setTimeout> | null },
  phase: BatchPhase,
  engine?: BatchEngine | null,
  uploads?: BatchUploads | null,
) {
  const joins = phase === 'idle'
  const viewer = useViewer.getState()
  const { dirtyNodes: dirty, hydrationId, hydrationToken } = useScene.getState()
  const sceneNodes = liveFrameNodes()
  const token = hydrationId ?? hydrationToken
  if (!token) hydration = null
  else if (hydration?.token !== token)
    hydration = {
      token,
      deadline: performance.now() + HYDRATION_STALL_MS,
      previousPending: Infinity,
      coarse: new CoarseItems(),
      published: false,
    }
  const startup = hydration?.published ? null : hydration
  // Re-sew a remounted level or an unmarked change in a plugin-owned subtree.
  for (const id of store.pruneDetached()) forcedChangedNodes.add(id)
  for (const id of impliedChanges(sceneNodes, performance.now())) forcedChangedNodes.add(id)

  const inputs = [
    sceneRegistry.revision,
    viewer.geometryRevision,
    getRegistryVersion(),
    sceneNodes,
    useScene.getState().materials,
    viewer.selection,
    viewer.hoveredId,
    viewer.walkthroughMode ? viewer.hoveredId : null,
    viewer.previewSelectedIds,
    viewer.externalSelectedIds,
    viewer.shading,
    viewer.textures,
    viewer.colorPreset,
    viewer.sceneTheme,
    viewer.levelMode,
    viewer.hideLevelsAboveSelection,
    viewer.levelsRevealing,
    useInteractive.getState(),
    useDrawnOverrides.getState(),
    useDrawnTransforms.getState(),
    isIsolationActive(),
    canFilterIsolationBatches(),
  ]
  const loading = (id: string) => modelLoading(id) || hostsBusy(id, sceneNodes, modelLoading)
  if (missed.size && (previousInputs?.[0] !== inputs[0] || previousInputs?.[1] !== inputs[1])) {
    for (const id of missed) staleNodes.add(id)
    missed.clear()
    unresolved.clear()
  } else {
    for (const [id, root] of unresolved) {
      if (root ? !root.children.length : loading(id)) continue
      staleNodes.add(id)
      unresolved.delete(id)
    }
  }
  const stable = previousInputs && inputs.every((value, i) => value === previousInputs![i])
  previousInputs = inputs
  // Reveal state is held outside Zustand and can change between two idle frames.
  if (
    stable &&
    !forcedChangedNodes.size &&
    !dirtyCheckNodes.size &&
    (!joins || (!startup && !staleNodes.size)) &&
    !pendingSurfaceLevels.size &&
    !paced.active &&
    !store.someNode(isNodeRevealing)
  )
    return
  const budget = engine?.frameBudget
  const pendingWalls = getPendingWallCount()
  const wallsByLevel = new Map<string, boolean>()
  /** A surface is trimmed by the walls of its own level: nothing else may hold it. */
  const wallsPendingOn = (levelId: string) => {
    if (!pendingWalls) return false
    let pending = wallsByLevel.get(levelId)
    if (pending === undefined) {
      pending = getPendingWallCount(levelId) > 0
      wallsByLevel.set(levelId, pending)
    }
    return pending
  }
  const wakeAfter = (delay: number) => {
    wakeRef.current = setTimeout(() => {
      wakeRef.current = null
      invalidate()
    }, delay)
  }
  const canBorrow = () =>
    hydrationToken &&
    !viewer.inputDragging &&
    !viewer.walkthroughMode &&
    !useDrawnTransforms.getState().transforms.size &&
    !useDrawnOverrides.getState().overrides.size &&
    budget?.borrowColdSlice(useScene.getState)
  const publish = () => {
    if (startup?.coarse.size && performance.now() < startup.deadline)
      wakeAfter(NODE_BATCH_SETTLE_MS)
    else if (startup) startup.published = true
  }
  let waitingForSources = false
  if (joins && startup) {
    const now = performance.now()
    const pending = dirty.size + pendingWalls + (budget?.pendingTiers ?? 0)
    if (startup.coarse.update(engine, loading) || pending < startup.previousPending)
      startup.deadline = now + HYDRATION_STALL_MS
    startup.previousPending = pending
    // A stranded mark may release readiness, never authorize a half-built join.
    if (pending && now < startup.deadline) {
      if (canBorrow()) budget?.allowColdBuild(true)
      wakeAfter(NODE_BATCH_SETTLE_MS)
      waitingForSources = true
    } else waitingForSources = !!dirty.size || pendingWalls > 0
    // Delay the registry diff until the first join. Existing holds still need releases.
    if (waitingForSources && budget && hydrationToken && !store.nodeIds().size) return
  }
  const nodeIds = getBatchableNodeIds()
  const draggingLevels = new Set<string>()
  for (const id of useDrawnOverrides.getState().overrides.keys()) {
    const node = sceneNodes[id as AnyNodeId]
    if (node?.type === 'wall' && node.parentId) draggingLevels.add(node.parentId)
  }
  for (const level of draggingLevels) pendingSurfaceLevels.add(level)
  for (const level of pendingSurfaceLevels) {
    if (!draggingLevels.has(level) && !wallsPendingOn(level)) pendingSurfaceLevels.delete(level)
  }

  let changed = forcedChangedNodes.size > 0

  for (const nodeId of forcedChangedNodes) {
    releaseNode(nodeId)
    staleNodes.add(nodeId)
  }
  forcedChangedNodes.clear()

  for (const id of observedDirtyNodes.keys()) {
    if (!dirty.has(id)) observedDirtyNodes.delete(id)
  }
  if (dirtyCheckNodes.size > 0) {
    const deferredChecks: string[] = []
    for (const nodeId of dirtyCheckNodes) {
      paced.cancel(nodeId)
      if (!store.has(nodeId)) {
        staleNodes.add(nodeId)
        changed = true
        continue
      }
      const node = sceneNodes[nodeId as AnyNodeId]
      const stateChanged = nodeStateByNode.get(nodeId) !== nodeBatchState(node)
      if (stateChanged || !syncPackedNode(nodeId)) {
        releaseNode(nodeId)
        staleNodes.add(nodeId)
        changed = true
      } else {
        if (
          dirty.has(nodeId as AnyNodeId) ||
          hostsBusy(nodeId, sceneNodes, (hostId) => dirty.has(hostId as AnyNodeId))
        ) {
          deferredChecks.push(nodeId)
        }
      }
    }
    dirtyCheckNodes.clear()
    for (const nodeId of deferredChecks) dirtyCheckNodes.add(nodeId)
  }

  const levelVisibility = levelVisibilityKey(sceneNodes, viewer)
  if (lastLevelVisibility !== levelVisibility) {
    lastLevelVisibility = levelVisibility
    dropPacedWave()
    // Shadow-only sources were rejected and dropped from the previous join wave.
    for (const nodeId of nodeIds) if (!store.has(nodeId)) staleNodes.add(nodeId)
    changed = true
  }

  const tinted = collectTintedNodes(nodeIds)
  const target = viewer.walkthroughMode ? viewer.hoveredId : null
  const loans = new Set<string>()
  if (target) {
    loans.add(target)
    addCompositeAncestors(target, sceneNodes, loans)
    for (const id of tinted) {
      if (hostsBusy(id, sceneNodes, (hostId) => loans.has(hostId))) loans.add(id)
    }
  }
  for (const id of walkOutlines) {
    if (tinted.has(id)) continue
    const candidate = syncPackedNode(id)
    if (candidate) {
      walkOutlines.delete(id)
      hideBatchedNode(candidate)
      applyEyeVisibility([id])
    } else {
      releaseNode(id)
      staleNodes.add(id)
      changed = true
    }
  }
  for (const nodeId of tinted) {
    if (!store.has(nodeId)) continue
    if (loans.has(nodeId)) {
      if (!walkOutlines.has(nodeId)) {
        walkOutlines.add(nodeId)
        applyEyeVisibility([nodeId])
        revealBatchedNode(nodeId)
      }
      continue
    }
    releaseNode(nodeId)
    staleNodes.add(nodeId)
    changed = true
  }

  // A node going out in a reverse play (an undo) moves its own meshes; the batch copy would stay
  // whole until the host took it out. It draws itself, and `deferred` below keeps it out until then.
  for (const nodeId of [...store.nodeIds()]) {
    if (!isNodeRevealing(nodeId)) continue
    releaseNode(nodeId)
    staleNodes.add(nodeId)
    changed = true
  }

  // A live override on a batched node — a collaborator's remote drag, a
  // programmatic move — has no local selection to tint it; the batch copy
  // would freeze at the join pose while the real meshes move.
  const liveOverrides = useDrawnOverrides.getState().overrides
  if (liveOverrides.size > 0) {
    const affected = new Set<string>()
    for (const nodeId of liveOverrides.keys()) {
      affected.add(nodeId)
      addCompositeAncestors(nodeId, sceneNodes, affected)
    }
    for (const id of affected) {
      if (!store.has(id)) continue
      releaseNode(id)
      staleNodes.add(id)
      changed = true
    }
  }

  // A door/window whose animation record just appeared must draw its own
  // meshes for the tween — the batch copy would hold the pre-swing pose. The
  // candidate filter keeps it out while the record lives; the completion
  // dirty mark re-stales it at the settled pose.
  const interactive = useInteractive.getState()
  for (const animated of [interactive.doorAnimations, interactive.windowAnimations]) {
    for (const nodeId of Object.keys(animated)) {
      if (!store.has(nodeId)) continue
      releaseNode(nodeId)
      staleNodes.add(nodeId)
      changed = true
    }
  }

  const repainted = changedSceneMaterials()
  if (appearanceChanged()) {
    releaseAll()
    for (const nodeId of nodeIds) staleNodes.add(nodeId)
    changed = true
  } else if (repainted) {
    for (const nodeId of nodeIds) {
      if (!repaintedBySceneMaterials(sceneNodes[nodeId as AnyNodeId], repainted)) continue
      paced.cancel(nodeId)
      if (store.has(nodeId)) releaseNode(nodeId)
      staleNodes.add(nodeId)
      changed = true
    }
  }

  // Deleted nodes carry no mark of their own, so membership is diffed by id
  // against last frame's registry — a size comparison would miss a same-size
  // add-and-remove (compound undo, paste-replace) and leave the removed
  // node's instances drawing as ghosts.
  if (knownNodeIds === null) {
    for (const nodeId of nodeIds) staleNodes.add(nodeId)
    changed = true
  } else {
    for (const nodeId of knownNodeIds) {
      if (nodeIds.has(nodeId)) continue
      paced.cancel(nodeId)
      if (store.has(nodeId)) releaseNode(nodeId)
      store.forgetReleased(nodeId)
      staleNodes.delete(nodeId)
      missed.delete(nodeId)
      unresolved.delete(nodeId)
      changed = true
    }
    let added = false
    for (const nodeId of nodeIds) {
      if (knownNodeIds.has(nodeId) || store.has(nodeId)) continue
      staleNodes.add(nodeId)
      added = true
      changed = true
    }
    // A new copy may make a loose bucket viable. Offer only the live meshes,
    // leaving every existing reservation and source hold in place.
    if (added) {
      for (const nodeId of nodeIds) {
        if (!store.has(nodeId) || partialNodes.has(nodeId)) staleNodes.add(nodeId)
      }
    }
  }
  knownNodeIds = nodeIds

  // Exact isolation filters individual source meshes. Presets and ghost
  // materials still need native geometry under their original hosts.
  const suspended = isIsolationActive() && !canFilterIsolationBatches()
  if (suspended !== batchingSuspended) {
    batchingSuspended = suspended
    releaseAll()
    staleNodes.clear()
    if (!suspended) for (const nodeId of nodeIds) staleNodes.add(nodeId)
    changed = true
  }
  if (batchingSuspended) {
    staleNodes.clear()
    return
  }

  const now = performance.now()
  if (changed) lastNodeChangeAtMs = now
  quietFrames = changed ? 0 : quietFrames + 1
  // A lit or still-dirty node is deferred, not dropped — it must rejoin once
  // the tint lifts or the mark drains, and nothing later would re-stale it.
  const overrides = useDrawnOverrides.getState()
  const liveTransforms = useDrawnTransforms.getState()
  const busy = (nodeId: string) => {
    const node = sceneNodes[nodeId as AnyNodeId]
    const levelId = node?.parentId ?? ''
    // Overrides defer like tint/dirt — an in-flight gesture ends with a
    // commit whose mark re-offers the node; dropping it here would strand it.
    return (
      tinted.has(nodeId) ||
      (node &&
        batchableConfig(node)?.waitsForWalls &&
        (wallsPendingOn(levelId) || pendingSurfaceLevels.has(levelId))) ||
      dirty.has(nodeId as AnyNodeId) ||
      // Still growing in from a construction reveal: its transform moves every frame.
      isNodeRevealing(nodeId) ||
      // A host still being rebuilt or revealed moves this node with it.
      hostsBusy(
        nodeId,
        sceneNodes,
        (hostId) => dirty.has(hostId as AnyNodeId) || isNodeRevealing(hostId),
      ) ||
      compositeDescendantsBusy(
        nodeId,
        sceneNodes,
        (descId) =>
          dirty.has(descId as AnyNodeId) ||
          isNodeRevealing(descId) ||
          overrides.get(descId) !== undefined ||
          liveTransforms.get(descId) !== undefined,
      ) ||
      overrides.get(nodeId) !== undefined ||
      liveTransforms.get(nodeId) !== undefined ||
      isSlotPaintPreviewActive(nodeId) ||
      isLegacyIntentFollowerPreviewActive(nodeId)
    )
  }
  const advancePacedWave = (deferToStale = true) => {
    if (!uploads || !budget) {
      dropPacedWave()
      return undefined
    }
    const ready = (nodeId: string) => nodeIds.has(nodeId) && !busy(nodeId)
    const wave = paced.advance({ budget, uploads, moving: phase === 'moving', ready })
    if (!wave) return undefined
    const unmatchedLevels = publishJoined(wave.candidates, wave.joined, sceneNodes, now)
    if (deferToStale) {
      if (unmatchedLevels.size) reofferLeftovers(unmatchedLevels, wave.candidates)
      for (const nodeId of wave.returned) if (nodeIds.has(nodeId)) staleNodes.add(nodeId)
    }
    return { unmatchedLevels, candidates: wave.candidates, returned: wave.returned }
  }
  if (paced.active && phase !== 'capture') {
    advancePacedWave()
    if (paced.active || !joins || (budget && budget.spentBytes >= RESTING_BYTES)) {
      if (joins && (paced.active || staleNodes.size)) wakeAfter(0)
      return
    }
  }
  // Moving frames still process releases but never repack a level.
  if (!joins || waitingForSources) return
  const cold = startup && canBorrow()
  if (!staleNodes.size) return publish()
  const settleMs = batchSettleMs()
  const pacing = !!(uploads && budget && lastCamera && !startup)
  const unsettled = pacing && settleMs === NODE_BATCH_SETTLE_MS && quietFrames < QUIET_FRAMES
  if (
    !cold &&
    (changed || unsettled || now - lastNodeChangeAtMs < settleMs) &&
    (!startup || now < startup.deadline)
  ) {
    wakeAfter(Math.max(0, lastNodeChangeAtMs + settleMs - now) + 20)
    return
  }

  let waiting = false
  const eligible: string[] = []
  const deferred = new Set<string>()
  waveDebug.runs++
  waveDebug.stale = staleNodes.size
  waveDebug.nullCandidates = 0
  for (const nodeId of staleNodes) {
    if (store.has(nodeId) && !partialNodes.has(nodeId)) continue
    if (busy(nodeId)) deferred.add(nodeId)
    else eligible.push(nodeId)
  }

  // Avoid scanning & sorting every level when the frame budget already belongs to another producer.
  let paused = false
  if (budget && !cold && budget.isBatchTurnBlocked?.('node-batches')) {
    paused = true
    budget.deferBatchOwner?.('node-batches')
    for (const id of eligible) deferred.add(id)
  }

  // A whole level is the smallest independent transaction. Splitting its
  // meshes could change the material threshold, instance decision or hit IDs.
  const waves = paused
    ? []
    : budget && engine && lastCamera
      ? orderedLevels(eligible, sceneNodes, lastCamera, engine.residency, budget)
      : [{ key: '', ids: eligible }]
  const candidates: BatchCandidate[] = []
  const joined: BatchCandidate['entries'] = []
  const pacedUnmatchedLevels = new Set<string>()
  const pacedCandidates: BatchCandidate[] = []
  for (const { key, ids } of waves) {
    // On a fresh ledger, reserve the indivisible level before collection. Otherwise
    // collection alone can use its entire deadline on every retry.
    const reserve = budget && cold && !budget.spentBytes
    if (
      paused ||
      (budget &&
        !(reserve
          ? budget.tryStartBatch('node-batches', key, 0)
          : budget.canPrepareBatch('node-batches', key)))
    ) {
      paused = true
      for (const id of ids) deferred.add(id)
      continue
    }
    const wave: BatchCandidate[] = []
    for (const nodeId of ids) {
      // Keep mesh indices stable for batchKey, even when a sibling is already held.
      const partial = partialNodes.get(nodeId)
      missed.delete(nodeId)
      unresolved.delete(nodeId)
      const candidate = collectForBatch(nodeId, !!partial)
      if (partial && candidate) candidate.entries = takeLoose(candidate, partial.loose)
      if (candidate?.entries.length) wave.push(candidate)
      else {
        const busy = !candidate && loading(nodeId)
        if (busy && startup && now < startup.deadline) {
          waiting = true
          deferred.add(nodeId)
          continue
        }
        if (!partial && nodeIds.has(nodeId)) {
          missed.add(nodeId)
          const root = sceneRegistry.nodes.get(nodeId)
          if (busy) unresolved.set(nodeId, null)
          else if (root && !root.children.length && !('isMesh' in root))
            unresolved.set(nodeId, root)
        }
        store.forgetReleased(nodeId)
        waveDebug.nullCandidates++
      }
    }
    if (!wave.length) continue
    if (pacing) {
      const stateOf = (id: string) => nodeBatchState(liveFrameNodes()[id as AnyNodeId])
      paced.begin(key, wave, MIN_BATCH_ENTRIES, stateOf)
      const finished = advancePacedWave(false)
      if (finished) {
        for (const levelId of finished.unmatchedLevels) pacedUnmatchedLevels.add(levelId)
        for (const candidate of finished.candidates) pacedCandidates.push(candidate)
        for (const nodeId of finished.returned) if (nodeIds.has(nodeId)) deferred.add(nodeId)
      }
      if (paced.active || (budget && budget.spentBytes >= RESTING_BYTES)) paused = true
      continue
    }
    if (budget && reserve) budget.chargeBytes(waveBytes(wave))
    else if (budget && !budget.tryStartBatch('node-batches', key, waveBytes(wave))) {
      for (const candidate of wave) deferred.add(candidate.nodeId)
      paused = true
      continue
    }
    for (const candidate of wave) candidates.push(candidate)
    // Only the entries actually taken by the store can leave the scene layer.
    for (const entry of store.join(wave, MIN_BATCH_ENTRIES)) joined.push(entry)
    if (budget) {
      for (const levelId of new Set(wave.map((candidate) => candidate.levelId))) {
        for (const child of sceneRegistry.nodes.get(levelId)?.children ?? []) {
          if (child.userData.nodeBatch && child.visible) budget.prepareBatchMesh(child as Mesh)
        }
      }
    }
  }
  const unmatchedLevels = publishJoined(candidates, joined, sceneNodes, now)
  for (const levelId of pacedUnmatchedLevels) unmatchedLevels.add(levelId)
  staleNodes.clear()
  for (const nodeId of deferred) staleNodes.add(nodeId)
  const reoffered = reofferLeftovers(unmatchedLevels, [...candidates, ...pacedCandidates])
  if (startup && joined.length) startup.deadline = performance.now() + HYDRATION_STALL_MS
  if (paused || reoffered.length || waiting) {
    if (cold && budget && (paused || reoffered.length)) budget.allowColdBuild(true)
    wakeAfter(paused || (cold && reoffered.length) ? 0 : settleMs + 20)
  } else publish()
}

// The headless bake/thumbnail worker loads `?disable=draw` pages: one capture,
// no interactive frames — batching there only risks the export (sources are
// layer-held exactly when the clone happens) and wins nothing.
const DRAW_DISABLED =
  typeof window !== 'undefined' &&
  new Set(
    (new URLSearchParams(window.location.search).get('disable') ?? '')
      .split(',')
      .map((s) => s.trim()),
  ).has('draw')

export const NodeBatchSystem = () => {
  if (DRAW_DISABLED) return null
  return <NodeBatchSystemActive />
}

const NodeBatchSystemActive = () => {
  const engine = useViewerEngine()
  const invalidate = useThree((state) => state.invalidate)
  const wakeRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => subscribeBatchInteractions(invalidate), [invalidate])

  // Before the consuming systems (priority 2+) clear the marks this frame.
  useFrame(captureChangedNodes, 1)
  useFrame(({ camera, gl }) => runBatchFrame(invalidate, wakeRef, camera, engine, gl), 5)

  // GLB export / thumbnail capture clones the live scene and prunes anything
  // off the scene layer — exactly where batched sources sit. Hand every node
  // its own meshes back synchronously before the clone; the settle window re-sews after.
  useLayoutEffect(() => {
    const clearWake = () => {
      pendingStartup.set(false)
      if (wakeRef.current) {
        clearTimeout(wakeRef.current)
        wakeRef.current = null
      }
    }
    const scheduleWake = () => {
      clearWake()
      wakeRef.current = setTimeout(() => {
        wakeRef.current = null
        invalidate()
      }, batchSettleMs() + 20)
    }
    const restoreForCapture = () => {
      if (hydration) hydration.published = true
      dropPacedWave()
      for (const nodeId of [...store.nodeIds()]) {
        releaseNode(nodeId)
        staleNodes.add(nodeId)
      }
      store.disposeAll()
      revealAllBatchedHolds()
      lastNodeChangeAtMs = performance.now()
      publishBatchStats()
      clearWake()
    }
    const onBeforeCapture = (event?: { preserveLod?: boolean }) => {
      activeCaptures++
      // A routine look hides no node of its own: the batches keep drawing through it. A capture
      // session freezes batch frames, so what changed since the last one is handed back here,
      // with no join: an edited or deleted node, or every node when the session changed the look.
      if (event?.preserveLod) {
        clearWake()
        captureChangedNodes()
        batchFrame(invalidate, wakeRef, 'capture')
        return
      }
      // No wake: a frame inside the capture would take the sources back before its clone.
      fullCaptureActive = true
      restoreForCapture()
    }
    const onAfterCapture = () => {
      if (activeCaptures > 0) activeCaptures--
      if (activeCaptures > 0 || !fullCaptureActive) return
      fullCaptureActive = false
      // An export's lock or a capture session still holds the frames; its own end wakes them.
      if (!lod0Locked() && !isCaptureSessionOn()) scheduleWake()
    }
    const releaseVisual = registerVisualOwner(async () => restoreForCapture(), scheduleWake)
    emitter.on('thumbnail:before-capture', onBeforeCapture)
    emitter.on('thumbnail:after-capture', onAfterCapture)
    return () => {
      releaseVisual()
      emitter.off('thumbnail:before-capture', onBeforeCapture)
      emitter.off('thumbnail:after-capture', onAfterCapture)
      clearWake()
    }
  }, [invalidate])

  // Scripted-probe hook, ?perf sessions only (mirrors __pascalPerf).
  useEffect(() => {
    if (typeof window === 'undefined' || !new URLSearchParams(window.location.search).has('perf'))
      return
    ;(window as unknown as { __itemBatch?: unknown }).__itemBatch = createBatchProbe({
      store,
      staleNodes,
      waveDebug,
      lastChangeAtMs: () => lastNodeChangeAtMs,
      releaseAllNow: () => {
        releaseAll()
        publishBatchStats()
      },
    })
    return () => {
      delete (window as unknown as { __itemBatch?: unknown }).__itemBatch
    }
  }, [])

  useEffect(
    () => () => {
      if (wakeRef.current) clearTimeout(wakeRef.current)
      resetNodeBatchState()
    },
    [],
  )

  return null
}
