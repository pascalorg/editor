'use client'
import {
  type AnyNode,
  type AnyNodeId,
  type DownspoutNode,
  downspoutMount,
  type GutterNode,
  type RoofSegmentNode,
  resolveAutomaticDownspoutLength,
  type SceneApi,
  usesAutomaticDownspoutLength,
} from '@pascal-app/core'
import { useEffect } from 'react'

const BROAD_AUTOMATIC_LENGTH_DEPENDENCY_TYPES = new Set<AnyNode['type']>([
  'site',
  'building',
  'level',
  'wall',
  'lean-to-extension',
  'roof',
])

function affectedAutomaticDownspoutIds(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  previous: Readonly<Record<AnyNodeId, AnyNode>>,
  changedIds: ReadonlySet<AnyNodeId>,
  automaticIds: ReadonlySet<AnyNodeId>,
): Set<AnyNodeId> {
  const affected = new Set<AnyNodeId>()
  const segments = new Set<AnyNodeId>()
  const roofs = new Set<AnyNodeId>()
  for (const id of changedIds) {
    if (automaticIds.has(id)) affected.add(id)
    const candidate = nodes[id] ?? previous[id]
    if (!candidate) continue
    if (BROAD_AUTOMATIC_LENGTH_DEPENDENCY_TYPES.has(candidate.type)) {
      return new Set(automaticIds)
    }
    if (candidate.type !== 'gutter' && candidate.type !== 'roof-segment') continue
    // Joining or breaking a run can move the outlet on another segment.
    // Include both roofs on reparenting and visit each at most once per batch.
    for (const snapshot of [nodes, previous]) {
      const changed = snapshot[id]
      const segmentId =
        changed?.type === 'gutter'
          ? (changed.roofSegmentId ?? changed.parentId)
          : changed?.type === 'roof-segment'
            ? changed.id
            : undefined
      if (!segmentId) continue
      segments.add(segmentId as AnyNodeId)
      const segment = snapshot[segmentId as AnyNodeId]
      if (segment?.parentId) roofs.add(segment.parentId as AnyNodeId)
    }
  }
  for (const roofId of roofs) {
    const roof = nodes[roofId]
    if (roof?.type !== 'roof') continue
    for (const childId of roof.children ?? []) segments.add(childId as AnyNodeId)
  }
  for (const segmentId of segments) {
    const segment = nodes[segmentId]
    if (segment?.type !== 'roof-segment') continue
    for (const childId of segment.children ?? []) {
      if (automaticIds.has(childId as AnyNodeId)) affected.add(childId as AnyNodeId)
    }
  }
  return affected
}

function automaticLengthUpdates(
  nodes: Record<AnyNodeId, AnyNode>,
  candidateIds: Iterable<AnyNodeId>,
) {
  const updates: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  for (const id of candidateIds) {
    const candidate = nodes[id]
    if (candidate?.type !== 'downspout' || !usesAutomaticDownspoutLength(candidate)) continue
    const downspout = candidate as DownspoutNode
    const { gutterId, outletId } = downspoutMount(downspout)
    const gutter = gutterId ? (nodes[gutterId as AnyNodeId] as GutterNode | undefined) : undefined
    const segment = gutter?.roofSegmentId
      ? (nodes[gutter.roofSegmentId as AnyNodeId] as RoofSegmentNode | undefined)
      : undefined
    const outlet = gutter?.outlets?.find((entry) => entry.id === outletId)
    if (!(gutter?.type === 'gutter' && segment?.type === 'roof-segment' && outlet)) continue
    const length = resolveAutomaticDownspoutLength(nodes, segment, gutter, outlet.offset)
    if (Math.abs(length - downspout.length) > 1e-6) {
      updates.push({ id: downspout.id as AnyNodeId, data: { length } as Partial<AnyNode> })
    }
  }
  return updates
}

export function initializeAutomaticDownspoutSync(sceneApi: SceneApi) {
  const applyChanges = sceneApi.applyChanges
  const subscribeNodes = sceneApi.subscribeNodes
  if (!(applyChanges && subscribeNodes)) return () => {}
  const automaticIds = new Set<AnyNodeId>()
  for (const node of Object.values(sceneApi.nodes())) {
    if (node.type === 'downspout' && usesAutomaticDownspoutLength(node)) {
      automaticIds.add(node.id as AnyNodeId)
    }
  }
  let syncing = false
  const apply = (nodes: Record<AnyNodeId, AnyNode>, candidateIds: Iterable<AnyNodeId>) => {
    const updates = automaticLengthUpdates(nodes, candidateIds)
    if (updates.length === 0) return
    syncing = true
    sceneApi.pauseHistory()
    try {
      applyChanges({ update: updates })
    } finally {
      sceneApi.resumeHistory()
      syncing = false
    }
  }
  apply(sceneApi.nodes() as Record<AnyNodeId, AnyNode>, automaticIds)
  return subscribeNodes((nodes, previous, changedIds) => {
    if (syncing) return
    for (const id of changedIds) {
      const node = nodes[id]
      if (node?.type === 'downspout' && usesAutomaticDownspoutLength(node)) automaticIds.add(id)
      else if (previous[id]?.type === 'downspout') automaticIds.delete(id)
    }
    if (!automaticIds.size) return
    const affected = affectedAutomaticDownspoutIds(nodes, previous, changedIds, automaticIds)
    if (affected.size > 0) apply(nodes as Record<AnyNodeId, AnyNode>, affected)
  })
}

const DownspoutSystem = ({ sceneApi }: { sceneApi: SceneApi }) => {
  useEffect(() => initializeAutomaticDownspoutSync(sceneApi), [sceneApi])
  return null
}

export default DownspoutSystem
