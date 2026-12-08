'use client'

import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  sceneRegistry,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  createBatchSettleWindow,
  familyForNode,
  getPendingWallRebuildCount,
  hasActiveLegacyIntentFollowerPreview,
  isIsolationActive,
  isLegacyIntentFollowerPreviewActive,
  isNodeRevealing,
  PERF_OVERLAY_ENABLED,
  pendingPerfWork,
  publishPerfBatchStats,
  registerMaterialCacheCleanup,
  subscribeLegacyIntentFollowerPreview,
  subscribeNodeGeometryRebuilds,
  useViewer,
  xrayActive,
} from '@pascal-app/viewer'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import type { Object3D } from 'three'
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
import { subscribeBatchReleases } from './release'
import { batchDrawCounts, NodeBatchStore } from './store'
import { type BatchCandidate, MIN_BATCH_ENTRIES, NODE_BATCH_SETTLE_MS } from './types'

/**
 * Orchestrates node draw-call batching (charter backlog #3a/#3b). Same shape
 * as `../../wall/wall-batch-system.tsx`: membership follows the scene dirty
 * signal, lit nodes draw themselves, appearance switches re-sew everything,
 * and joins wait for a quiet window. The container differs — `NodeBatchStore`
 * holds BatchedMeshes, so membership changes are instance add/deletes, not
 * resews.
 */

const store = new NodeBatchStore(
  (levelId: string) => sceneRegistry.nodes.get(levelId) as Object3D | undefined,
)

/**
 * Marks captured before the consuming systems (priority 2+) clear them — the
 * walls' `drainRebuiltWalls` ledger, done from the outside: a priority-1 pass
 * snapshots which nodes this frame touched. A dirty host cascades to the
 * batchable nodes it carries, and each already-batched node is verified at
 * priority 5 so unchanged rebuilds and unmoved hosts never release instances.
 */
const dirtyCheckNodes = new Set<string>()
// A mark is new work only when it first appears, its node changes, or a system consumes it.
const observedDirtyNodes = new Map<AnyNodeId, AnyNode>()
/** Unconditional releases from interactions, rebuild notifications and composite-host cascades. */
const forcedChangedNodes = new Set<string>()
/** Transform, visibility and material-slot signature captured when each node joined its batch. */
const nodeStateByNode = new Map<string, string>()

function encodeNumericField(value: unknown): string {
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.join(',')
  return ''
}

function encodeSlots(slots: unknown): string {
  if (!slots || typeof slots !== 'object') return ''
  const entries = Object.entries(slots as Record<string, unknown>)
  if (entries.length === 0) return ''
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  let out = ''
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) out += ','
    out += `${entries[i]![0]}=${String(entries[i]![1] ?? '')}`
  }
  return out
}

function encodeMaterialField(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `${String(record.preset ?? '')}:${String(record.color ?? '')}:${String(record.roughness ?? '')}:${String(record.metalness ?? '')}:${String(record.opacity ?? '')}`
  }
  return ''
}

function nodeBatchState(node: AnyNode | undefined): string {
  if (!node) return ''
  const record = node as Record<string, unknown>
  return [
    node.parentId ?? '',
    node.visible !== false ? '1' : '0',
    encodeNumericField(record.position),
    encodeNumericField(record.rotation),
    encodeNumericField(record.scale),
    encodeSlots(record.slots),
    encodeMaterialField(record.material),
    encodeMaterialField(record.materialPreset),
    encodeMaterialField(record.color),
  ].join('|')
}
/** Scene containers: their children are organised under them, not carried by them. */
const CONTAINER_TYPES = new Set(['level', 'building', 'site'])
const pendingSurfaceLevels = new Set<string>()
const staleNodes = new Set<string>()
/**
 * Members whose wave joined only part of their meshes (the rest fell under
 * MIN_BATCH_ENTRIES). `store.has` locks them out of later waves, so a new
 * placement releases them for a full re-collect — the new copy may be what
 * makes their leftover buckets viable.
 */
const partialNodes = new Set<string>()
/**
 * Candidates whose whole wave fell under MIN_BATCH_ENTRIES. When a NEW
 * leftover appears (the missing bucket-mate arriving late — it was deferred
 * as selected/dirty/loading when its peers' wave ran), the whole set is
 * re-offered in one wave so the bucket finally tallies together. A stable
 * leftover set re-offers nothing, so genuinely small scenes stay quiet.
 */
const leftoverNodes = new Set<string>()
/** Last frame's batchable ids, for the add/remove diff below. */
let knownNodeIds: ReadonlySet<string> | null = null
// Probe-only counters (?perf sessions read them via __itemBatch).
const waveDebug = { runs: 0, stale: 0, candidates: 0, joined: 0, nullCandidates: 0 }
let lastNodeChangeAtMs = 0
let batchingSuspended = false
let lastLevelMode: string | undefined
let lastHideAbove: boolean | undefined
let lastSelectedLevel: string | null | undefined
let lastLevelsRevealing: readonly string[] | undefined

type AppearanceInputs = {
  shading: unknown
  textures: unknown
  colorPreset: unknown
  sceneTheme: unknown
  materials: object | null
}

const lastAppearance: AppearanceInputs = {
  shading: undefined,
  textures: undefined,
  colorPreset: undefined,
  sceneTheme: undefined,
  materials: null,
}

// Same inputs as the wall batch: these re-resolve every batched node's
// materials without marking a node (per-node paint goes through `node.slots`
// → a dirty mark).
function appearanceChanged(): boolean {
  const viewer = useViewer.getState()
  const materials = useScene.getState().materials as object
  if (
    lastAppearance.shading === viewer.shading &&
    lastAppearance.textures === viewer.textures &&
    lastAppearance.colorPreset === viewer.colorPreset &&
    lastAppearance.sceneTheme === viewer.sceneTheme &&
    lastAppearance.materials === materials
  ) {
    return false
  }
  lastAppearance.shading = viewer.shading
  lastAppearance.textures = viewer.textures
  lastAppearance.colorPreset = viewer.colorPreset
  lastAppearance.sceneTheme = viewer.sceneTheme
  lastAppearance.materials = materials
  return true
}

export function resetNodeBatchState() {
  settleWindow.drained()
  visibilityFamily = undefined
  visibilityNodes = undefined
  releaseAll()
  dirtyCheckNodes.clear()
  observedDirtyNodes.clear()
  forcedChangedNodes.clear()
  nodeStateByNode.clear()
  pendingSurfaceLevels.clear()
  staleNodes.clear()
  partialNodes.clear()
  leftoverNodes.clear()
  knownNodeIds = null
  lastNodeChangeAtMs = 0
  batchingSuspended = false
  lastLevelMode = undefined
  lastHideAbove = undefined
  lastSelectedLevel = undefined
  lastLevelsRevealing = undefined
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

function releaseNode(nodeId: string) {
  partialNodes.delete(nodeId)
  leftoverNodes.delete(nodeId)
  nodeStateByNode.delete(nodeId)
  store.release(nodeId)
  revealBatchedNode(nodeId)
}

function releaseAll() {
  for (const nodeId of [...store.nodeIds()]) releaseNode(nodeId)
  store.disposeAll()
  // Tracked refs can go stale when a system rebuilt a batched node's meshes;
  // the sweep guarantees nothing stays draw-hidden after a full stand-down.
  revealAllBatchedHolds()
}

let visibilityFamily: string | null | undefined
let visibilityNodes: unknown

function updateBatchVisibility() {
  const viewer = useViewer.getState()
  const nodes = useScene.getState().nodes
  const family = xrayActive(viewer) ? viewer.xrayFamily : null
  if (family === visibilityFamily && (family === null || nodes === visibilityNodes)) return
  visibilityFamily = family
  visibilityNodes = nodes
  store.setVisibility(
    family !== null
      ? (id) => {
          const node = nodes[id as AnyNodeId]
          const family = node && familyForNode(node)
          return family === undefined || family === viewer.xrayFamily
        }
      : null,
  )
}

export function subscribeBatchInteractions(invalidate: () => void): () => void {
  // A gesture or release on a host moves what it carries too.
  const changed = (nodeId: string) => {
    const nodes = useScene.getState().nodes
    const ids = new Set<string>()
    if (batchableConfig(nodes[nodeId as AnyNodeId]) || store.has(nodeId)) ids.add(nodeId)
    addBatchableDescendants(nodeId, nodes, ids)
    addCompositeAncestors(nodeId, nodes, ids)
    if (ids.size === 0) return
    for (const id of ids) {
      releaseNode(id)
      forcedChangedNodes.add(id)
    }
    invalidate()
  }
  // The viewport draws at priority 1, before the priority-5 join/release pass.
  const unsubscribeFamily = useViewer.subscribe((state, previous) => {
    if (
      state.xrayFamily !== previous.xrayFamily ||
      state.walkthroughMode !== previous.walkthroughMode
    ) {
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
  const unsubscribeTransforms = useLiveTransforms.subscribe((state, previous) => {
    for (const nodeId of state.transforms.keys()) {
      if (!previous.transforms.has(nodeId)) changed(nodeId)
    }
    for (const nodeId of previous.transforms.keys()) {
      if (!state.transforms.has(nodeId)) changed(nodeId)
    }
  })
  // A live override on a host tints what it carries; its end may batch them again.
  const unsubscribeOverrides = useLiveNodeOverrides.subscribe((state, previous) => {
    if (state.overrides !== previous.overrides) invalidate()
  })
  const unsubscribePreviews = subscribeSlotPaintPreviews(changed)
  const unsubscribeFollowerPreviews = subscribeLegacyIntentFollowerPreview((nodeId, active) => {
    if (active) {
      changed(nodeId)
      return
    }
    const nodes = useScene.getState().nodes
    const ids = new Set<string>()
    if (batchableConfig(nodes[nodeId as AnyNodeId]) || store.has(nodeId)) ids.add(nodeId)
    addBatchableDescendants(nodeId, nodes, ids)
    addCompositeAncestors(nodeId, nodes, ids)
    if (ids.size === 0) return
    for (const id of ids) staleNodes.add(id)
    invalidate()
  })
  const unsubscribeReleases = subscribeBatchReleases(changed)
  const unsubscribeRebuilds = subscribeNodeGeometryRebuilds(changed)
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
    unsubscribeReleases()
    unsubscribeRebuilds()
    unsubscribeMaterials()
  }
}

export function captureChangedNodes() {
  const dirty = useScene.getState().dirtyNodes
  if (dirty.size === 0) return
  const nodes = useScene.getState().nodes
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
let perfTinted: ReadonlySet<string> = new Set()
let perfEmptyPending = false

export function runBatchFrame(
  invalidate: () => void,
  wakeRef: { current: ReturnType<typeof setTimeout> | null },
) {
  let succeeded = false
  try {
    runBatchFrameImpl(invalidate, wakeRef)
    succeeded = true
  } finally {
    if (PERF_OVERLAY_ENABLED)
      pendingBatch.set(
        succeeded &&
          !batchingSuspended &&
          (perfEmptyPending ||
            pendingSurfaceLevels.size > 0 ||
            [...staleNodes].some(
              (id) =>
                !perfTinted.has(id) &&
                !isSlotPaintPreviewActive(id) &&
                !isLegacyIntentFollowerPreviewActive(id),
            )),
      )
  }
}

const settleWindow = createBatchSettleWindow(NODE_BATCH_SETTLE_MS)

function batchSettleMs(): number {
  return settleWindow.delay(
    useViewer.getState().inputDragging ||
      useLiveNodeOverrides.getState().overrides.size > 0 ||
      useLiveTransforms.getState().transforms.size > 0 ||
      hasActiveLegacyIntentFollowerPreview(),
  )
}

function runBatchFrameImpl(
  invalidate: () => void,
  wakeRef: { current: ReturnType<typeof setTimeout> | null },
) {
  // A frame consumes the previous wake, even when only event-deferred nodes remain.
  if (wakeRef.current) clearTimeout(wakeRef.current)
  wakeRef.current = null
  try {
    processBatchFrame(invalidate, wakeRef)
  } finally {
    updateBatchVisibility()
    store.flushReleases()
    const settleMs = batchSettleMs()
    const emptyPending = store.pruneEmpty(
      performance.now(),
      pendingSurfaceLevels,
      staleNodes.size > 0 ? lastNodeChangeAtMs + Math.max(20, settleMs) : 0,
      settleMs,
    )
    if (PERF_OVERLAY_ENABLED) perfEmptyPending = emptyPending
    // A commit can precede its worker results. Keep its fast window until those
    // producers drain too, even if no stale batch member has arrived yet.
    if (
      !emptyPending &&
      staleNodes.size === 0 &&
      pendingSurfaceLevels.size === 0 &&
      getPendingWallRebuildCount() === 0 &&
      useScene.getState().dirtyNodes.size === 0
    )
      settleWindow.drained()
    if (emptyPending && !wakeRef.current) {
      wakeRef.current = setTimeout(() => {
        wakeRef.current = null
        invalidate()
      }, settleMs + 20)
    }
    publishBatchStats()
  }
}

function processBatchFrame(
  invalidate: () => void,
  wakeRef: { current: ReturnType<typeof setTimeout> | null },
) {
  const nodeIds = getBatchableNodeIds()
  const sceneNodes = useScene.getState().nodes
  const draggingLevels = new Set<string>()
  for (const id of useLiveNodeOverrides.getState().overrides.keys()) {
    const node = sceneNodes[id as AnyNodeId]
    if (node?.type === 'wall' && node.parentId) draggingLevels.add(node.parentId)
  }
  for (const level of draggingLevels) pendingSurfaceLevels.add(level)
  const wallsPending = getPendingWallRebuildCount() > 0
  for (const level of pendingSurfaceLevels) {
    if (!draggingLevels.has(level) && !wallsPending) pendingSurfaceLevels.delete(level)
  }

  let changed = forcedChangedNodes.size > 0

  // A level-subtree remount (thumbnail capture, tool-state swings) replaces
  // the registry groups: batches die with the old groups and fresh sources
  // mount with no hold. Detect it by parent identity and re-sew.
  for (const nodeId of store.pruneDetached()) {
    releaseNode(nodeId)
    staleNodes.add(nodeId)
    changed = true
  }

  for (const nodeId of forcedChangedNodes) {
    releaseNode(nodeId)
    staleNodes.add(nodeId)
  }
  forcedChangedNodes.clear()

  const currentDirty = useScene.getState().dirtyNodes
  for (const id of observedDirtyNodes.keys()) {
    if (!currentDirty.has(id)) observedDirtyNodes.delete(id)
  }
  if (dirtyCheckNodes.size > 0) {
    const deferredChecks: string[] = []
    for (const nodeId of dirtyCheckNodes) {
      if (!store.has(nodeId)) {
        staleNodes.add(nodeId)
        changed = true
        continue
      }
      const node = sceneNodes[nodeId as AnyNodeId]
      const stateChanged = nodeStateByNode.get(nodeId) !== nodeBatchState(node)
      const candidate = stateChanged
        ? null
        : collectBatchCandidate(nodeId, { ignoreBatchedHold: true })
      const sync =
        stateChanged || !candidate ? 'changed' : store.syncUnchangedNode(nodeId, candidate)
      if (sync === 'changed') {
        releaseNode(nodeId)
        staleNodes.add(nodeId)
        changed = true
      } else {
        if (sync === 'mesh-refs-changed' && candidate) syncBatchedMeshHolds(candidate)
        if (
          currentDirty.has(nodeId as AnyNodeId) ||
          hostsBusy(nodeId, sceneNodes, (hostId) => currentDirty.has(hostId as AnyNodeId))
        ) {
          deferredChecks.push(nodeId)
        }
      }
    }
    dirtyCheckNodes.clear()
    for (const nodeId of deferredChecks) dirtyCheckNodes.add(nodeId)
  }

  const viewer = useViewer.getState()
  if (
    lastLevelMode !== viewer.levelMode ||
    lastHideAbove !== viewer.hideLevelsAboveSelection ||
    lastSelectedLevel !== viewer.selection.levelId ||
    lastLevelsRevealing !== viewer.levelsRevealing
  ) {
    lastLevelMode = viewer.levelMode
    lastHideAbove = viewer.hideLevelsAboveSelection
    lastSelectedLevel = viewer.selection.levelId
    lastLevelsRevealing = viewer.levelsRevealing
    // Shadow-only sources were rejected and dropped from the previous join wave.
    for (const nodeId of nodeIds) if (!store.has(nodeId)) staleNodes.add(nodeId)
    changed = true
  }

  const tinted = collectTintedNodes(nodeIds)
  if (PERF_OVERLAY_ENABLED) perfTinted = tinted
  for (const nodeId of tinted) {
    if (!store.has(nodeId)) continue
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
  const liveOverrides = useLiveNodeOverrides.getState().overrides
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

  if (appearanceChanged()) {
    releaseAll()
    for (const nodeId of nodeIds) staleNodes.add(nodeId)
    changed = true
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
      if (store.has(nodeId)) releaseNode(nodeId)
      staleNodes.delete(nodeId)
      changed = true
    }
    let added = false
    for (const nodeId of nodeIds) {
      if (knownNodeIds.has(nodeId) || store.has(nodeId)) continue
      staleNodes.add(nodeId)
      added = true
      changed = true
    }
    // A newly placed copy can be what pushes an under-threshold bucket over
    // MIN_BATCH_ENTRIES — earlier copies were dropped from staleNodes when
    // their wave came up short, so re-stale everything unbatched, and release
    // partial members so their leftover meshes get re-offered too.
    if (added) {
      for (const nodeId of nodeIds) {
        if (!store.has(nodeId)) staleNodes.add(nodeId)
      }
      for (const nodeId of [...partialNodes]) {
        releaseNode(nodeId)
        staleNodes.add(nodeId)
      }
    }
  }
  knownNodeIds = nodeIds

  // Isolation hides everything outside the focused subtree; batches hang off
  // level roots and would go dark with them, leaving members drawn by nobody
  // when a batched node is the focus. Stand down entirely, re-sew after.
  const suspended = isIsolationActive()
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
  if (staleNodes.size === 0) return

  const settleMs = batchSettleMs()
  const settled = !changed && now - lastNodeChangeAtMs >= settleMs
  if (!settled) {
    wakeRef.current = setTimeout(
      () => {
        wakeRef.current = null
        invalidate()
      },
      Math.max(0, lastNodeChangeAtMs + settleMs - now) + 20,
    )
    return
  }

  const dirty = useScene.getState().dirtyNodes
  const candidates: BatchCandidate[] = []
  // A lit or still-dirty node is deferred, not dropped — it must rejoin once
  // the tint lifts or the mark drains, and nothing later would re-stale it.
  const deferred = new Set<string>()
  waveDebug.runs++
  waveDebug.stale = staleNodes.size
  waveDebug.nullCandidates = 0
  const overrides = useLiveNodeOverrides.getState()
  for (const nodeId of staleNodes) {
    if (store.has(nodeId)) continue
    const node = sceneNodes[nodeId as AnyNodeId]
    // Overrides defer like tint/dirt — an in-flight gesture ends with a
    // commit whose mark re-offers the node; dropping it here would strand it.
    const lit = tinted.has(nodeId)
    if (
      (node &&
        batchableConfig(node)?.waitsForWalls &&
        (wallsPending || pendingSurfaceLevels.has(node.parentId ?? ''))) ||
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
          useLiveTransforms.getState().get(descId) !== undefined,
      ) ||
      overrides.get(nodeId) !== undefined ||
      useLiveTransforms.getState().get(nodeId) !== undefined ||
      isSlotPaintPreviewActive(nodeId) ||
      isLegacyIntentFollowerPreviewActive(nodeId)
    ) {
      deferred.add(nodeId)
      continue
    }
    if (lit) {
      // A tint lifts with a selection, hover or gesture change, which wakes the batch frame
      // (`subscribeBatchInteractions`). Polling for it kept frames running for as long as a
      // node stayed selected, and starved the work that settles an edit.
      deferred.add(nodeId)
      continue
    }
    const candidate = collectBatchCandidate(nodeId)
    if (candidate) candidates.push(candidate)
    else {
      store.forgetReleased(nodeId)
      waveDebug.nullCandidates++
    }
  }
  waveDebug.candidates = candidates.length

  // Hide exactly what the store took — an entry it skipped (below the
  // new-batch threshold, rejected geometry, missing level root) must keep
  // drawing itself.
  const joined = store.join(candidates, MIN_BATCH_ENTRIES)
  waveDebug.joined = joined.length
  const joinedByNode = new Map<string, typeof joined>()
  for (const entry of joined) {
    const bucket = joinedByNode.get(entry.nodeId)
    if (bucket) bucket.push(entry)
    else joinedByNode.set(entry.nodeId, [entry])
  }
  let newLeftovers = false
  for (const candidate of candidates) {
    if (!joinedByNode.has(candidate.nodeId)) {
      if (!leftoverNodes.has(candidate.nodeId)) newLeftovers = true
      leftoverNodes.add(candidate.nodeId)
    }
  }
  for (const candidate of candidates) {
    const joinedEntries = joinedByNode.get(candidate.nodeId)
    if (!joinedEntries) continue
    leftoverNodes.delete(candidate.nodeId)
    hideBatchedNode({
      nodeId: candidate.nodeId,
      levelId: candidate.levelId,
      entries: joinedEntries,
    })
    nodeStateByNode.set(candidate.nodeId, nodeBatchState(sceneNodes[candidate.nodeId as AnyNodeId]))
    if (joinedEntries.length < candidate.entries.length) partialNodes.add(candidate.nodeId)
  }
  staleNodes.clear()
  for (const nodeId of deferred) staleNodes.add(nodeId)
  // A new leftover may be the bucket-mate its peers were missing — re-offer
  // the whole set together next wave.
  if (newLeftovers) for (const nodeId of leftoverNodes) staleNodes.add(nodeId)
  // Only a new bucket-mate needs another wave. Interaction changes and rebuilds wake
  // deferred nodes themselves; polling them would keep stationary previews and stuck marks alive.
  if (newLeftovers) {
    wakeRef.current = setTimeout(() => {
      wakeRef.current = null
      invalidate()
    }, settleMs + 20)
  }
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
  const invalidate = useThree((state) => state.invalidate)
  const wakeRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => pendingBatch.set(false), [])

  useEffect(() => subscribeBatchInteractions(invalidate), [invalidate])

  // Before the consuming systems (priority 2+) clear the marks this frame.
  useFrame(captureChangedNodes, 1)
  useFrame(() => runBatchFrame(invalidate, wakeRef), 5)

  // GLB export / thumbnail capture clones the live scene and prunes anything
  // off the scene layer — exactly where batched sources sit. Hand every node
  // its own meshes back before the clone; the settle window re-sews after.
  useEffect(() => {
    const restoreForCapture = () => {
      for (const nodeId of [...store.nodeIds()]) {
        releaseNode(nodeId)
        staleNodes.add(nodeId)
      }
      store.disposeAll()
      revealAllBatchedHolds()
      lastNodeChangeAtMs = performance.now()
      // A capture runs outside the frame loop, often on a resting engine: wake it once the
      // settle window passes, or the released nodes stay unbatched (and stale) indefinitely.
      if (wakeRef.current) clearTimeout(wakeRef.current)
      wakeRef.current = setTimeout(() => {
        wakeRef.current = null
        invalidate()
      }, batchSettleMs() + 20)
    }
    emitter.on('thumbnail:before-capture', restoreForCapture)
    return () => {
      emitter.off('thumbnail:before-capture', restoreForCapture)
    }
  }, [invalidate])

  // Scripted-probe hook, ?perf sessions only (mirrors __pascalPerf).
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).has('perf')) return
    const probe = {
      stats: () => store.stats(),
      staleCount: () => staleNodes.size,
      lastChangeAgoMs: () => performance.now() - lastNodeChangeAtMs,
      has: (nodeId: string) => store.has(nodeId),
      ids: () => [...store.nodeIds()],
      hovered: () => useViewer.getState().hoveredId ?? null,
      wave: () => ({ ...waveDebug }),
      releaseAllNow: () => {
        releaseAll()
        publishBatchStats()
      },
      staleAllNow: () => {
        for (const nodeId of getBatchableNodeIds()) staleNodes.add(nodeId)
      },
      batchRender: () => {
        const out: Array<{
          segments: number
          merged: number
          mergedDrawCount: number
          visibleChain: boolean
          instances: number
        }> = []
        for (const levelId of sceneRegistry.byType.level ?? []) {
          const root = sceneRegistry.nodes.get(levelId)
          root?.traverse((child) => {
            if (child.name !== 'item-batch') return
            let chain = true
            let walker: typeof child | null = child
            let top: typeof child = child
            while (walker) {
              if (walker.visible === false) chain = false
              top = walker
              walker = walker.parent as typeof child | null
            }
            const b = child as unknown as { instanceCount?: number }
            out.push({
              ...batchDrawCounts(child),
              visibleChain: chain && (top as { isScene?: boolean }).isScene === true,
              instances: b.instanceCount ?? -1,
            })
          })
        }
        return out
      },
      // Emits the real capture event and reports what is still draw-hidden
      // afterwards — a nonzero heldSources here is exactly what the GLB
      // exporter would prune.
      simulateCapture: () => {
        emitter.emit('thumbnail:before-capture', undefined)
        let batchMeshes = 0
        const heldMeshes: string[] = []
        for (const levelId of sceneRegistry.byType.level ?? []) {
          const root = sceneRegistry.nodes.get(levelId)
          root?.traverse((child) => {
            if (child.name === 'item-batch') batchMeshes++
            else if ((child as { isMesh?: boolean }).isMesh && !child.layers.isEnabled(0)) {
              heldMeshes.push(`${child.name || '?'}`)
            }
          })
        }
        return { batchMeshes, held: heldMeshes.length, heldNames: heldMeshes.slice(0, 20) }
      },
      sceneCensus: () => {
        let batchMeshes = 0
        let heldSources = 0
        for (const levelId of sceneRegistry.byType.level ?? []) {
          const root = sceneRegistry.nodes.get(levelId)
          root?.traverse((child) => {
            if (child.name === 'item-batch') batchMeshes++
            else if ((child as { isMesh?: boolean }).isMesh && !child.layers.isEnabled(0)) {
              heldSources++
            }
          })
        }
        return { batchMeshes, heldSources }
      },
    }
    ;(window as unknown as { __itemBatch?: unknown }).__itemBatch = probe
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
