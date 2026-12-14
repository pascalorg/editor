'use client'

import type { AnyNode, AnyNodeId, SceneApi } from '@pascal-app/core'
import { useEffect } from 'react'
import { LEAN_TO_EXTENSION_GEOMETRY_REVISION } from './layout'
import {
  leanToExtensionSignature,
  planLeanToManagedChanges,
  resolveEffectiveLeanTo,
} from './reconcile'
import { resolveLeanToHostRoof } from './roof-attachment'

const BROAD_LEAN_TO_DEPENDENCY_TYPES = new Set<AnyNode['type']>([
  'site',
  'building',
  'level',
  'slab',
  'wall',
  'lean-to-extension',
  'roof',
  'roof-segment',
])

function affectedLeanToIds(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  previous: Readonly<Record<AnyNodeId, AnyNode>>,
  changedIds: ReadonlySet<AnyNodeId>,
  leanToIds: ReadonlySet<AnyNodeId>,
): Set<AnyNodeId> {
  const affected = new Set<AnyNodeId>()
  for (const id of changedIds) {
    const candidate = nodes[id] ?? previous[id]
    if (!candidate) continue
    if (candidate.type === 'lean-to-extension') affected.add(id)
    const managedBy = (candidate.metadata as Record<string, unknown> | undefined)?.managedByLeanTo
    if (typeof managedBy === 'string') affected.add(managedBy as AnyNodeId)
    let parentId = candidate.parentId as AnyNodeId | null
    const seen = new Set<AnyNodeId>()
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      const parent = nodes[parentId] ?? previous[parentId]
      if (!parent) break
      if (parent.type === 'lean-to-extension') {
        affected.add(parent.id as AnyNodeId)
        break
      }
      parentId = parent.parentId as AnyNodeId | null
    }
    if (BROAD_LEAN_TO_DEPENDENCY_TYPES.has(candidate.type)) {
      for (const leanToId of leanToIds) affected.add(leanToId)
    }
  }
  return affected
}

export function initializeLeanToExtensionSync(sceneApi: SceneApi) {
  const applyChanges = sceneApi.applyChanges
  const subscribeNodes = sceneApi.subscribeNodes
  if (!(applyChanges && subscribeNodes)) return () => {}
  const signatures = new Map<AnyNodeId, string>()
  const leanToIds = new Set<AnyNodeId>()
  for (const node of Object.values(sceneApi.nodes())) {
    if (node.type === 'lean-to-extension') leanToIds.add(node.id as AnyNodeId)
  }
  let syncing = false
  const reconcile = (candidateIds: Iterable<AnyNodeId>) => {
    const nodes = sceneApi.nodes() as Record<AnyNodeId, AnyNode>

    for (const id of candidateIds) {
      const candidate = nodes[id]
      if (candidate?.type !== 'lean-to-extension') {
        signatures.delete(id)
        leanToIds.delete(id)
        continue
      }
      const leanTo = candidate
      const effectiveLeanTo = resolveEffectiveLeanTo(leanTo, nodes)
      const hostRoof = resolveLeanToHostRoof(effectiveLeanTo, nodes)
      const signature = leanToExtensionSignature(effectiveLeanTo, hostRoof, nodes)
      if (signatures.get(id) === signature) continue

      const { create, update, remove } = planLeanToManagedChanges(leanTo, nodes, {
        effectiveLeanTo,
        hostRoof,
      })

      if (create.length > 0 || update.length > 0 || remove.length > 0) {
        syncing = true
        sceneApi.pauseHistory()
        try {
          applyChanges({ create, update, delete: remove })
        } finally {
          sceneApi.resumeHistory()
          syncing = false
        }
      }
      signatures.set(id, signature)
    }
  }

  reconcile(leanToIds)
  return subscribeNodes((nodes, previous, changedIds) => {
    if (syncing) return
    for (const id of changedIds) {
      if (nodes[id]?.type === 'lean-to-extension') leanToIds.add(id)
    }
    const affected = affectedLeanToIds(nodes, previous, changedIds, leanToIds)
    if (affected.size > 0) {
      // A scene import can hydrate an extension before its managed roof,
      // segment, and gutter children. Invalidate the cached signature for
      // every dependent change so that a later child batch cannot skip the
      // repair of persisted layout metadata.
      for (const id of affected) signatures.delete(id)
      reconcile(affected)
    }
  })
}

const LeanToExtensionSystem = ({ sceneApi }: { sceneApi: SceneApi }) => {
  useEffect(() => {
    void LEAN_TO_EXTENSION_GEOMETRY_REVISION
    for (const node of Object.values(sceneApi.nodes())) {
      if (node.type === 'lean-to-extension') sceneApi.markDirty(node.id as AnyNodeId)
    }
    return initializeLeanToExtensionSync(sceneApi)
  }, [sceneApi])

  return null
}

export default LeanToExtensionSystem
