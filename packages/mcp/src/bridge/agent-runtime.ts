import {
  type AgentHostRuntime,
  type SceneChanges,
  withoutPlannedFields,
  writeCollections,
} from '@pascal-app/core/agent-operations'
import { refuse } from '@pascal-app/core/agent-tools'
import { untracked } from '@pascal-app/core/runtime'
import type { AnyNode, AnyNodeId } from '@pascal-app/core/schema'
import type { SceneOperations } from '../operations'
import { asPlanned } from './planned-patches'
import type { Patch } from './scene-bridge'

export function toPatches(changes: SceneChanges): Patch[] {
  return [
    ...(changes.materials ?? []).map((material) => ({ op: 'upsert_material' as const, material })),
    ...(changes.create ?? []).map(({ node, parentId }) => ({
      op: 'create' as const,
      node,
      parentId: parentId as AnyNodeId | undefined,
    })),
    ...(changes.update ?? []).map(({ id, data }) => ({
      op: 'update' as const,
      id: id as AnyNodeId,
      data,
    })),
    ...(changes.delete ?? []).map((id) => ({
      op: 'delete' as const,
      id: id as AnyNodeId,
      cascade: true,
    })),
  ]
}

/** `patches` without the fields only a planner writes; one that would change them is refused. */
function withoutReceipts(patches: Patch[], nodes: Readonly<Record<string, AnyNode>>): Patch[] {
  const created = new Map<string, AnyNode>()
  return patches.map((patch) => {
    if (patch.op === 'create') {
      const node = withoutPlannedFields(patch.node, patch.node)
      created.set(node.id, node)
      return { ...patch, node }
    }
    if (patch.op !== 'update') return patch
    const node = created.get(patch.id) ?? nodes[patch.id]
    return node ? { ...patch, data: withoutPlannedFields(node, patch.data, node) } : patch
  })
}

function runtimeOf(bridge: SceneOperations, apply: (patches: Patch[]) => void): AgentHostRuntime {
  return {
    getNodes: () => bridge.getNodes(),
    applyChanges: (changes) => {
      if (
        changes.materials?.length &&
        (bridge.supportsMaterialUpserts !== true || bridge.getMaterials?.() === undefined)
      )
        refuse(
          'materials_unavailable',
          'This host cannot atomically persist native materials; nothing was painted.',
        )
      const next = toPatches(changes)
      if (next.length) apply(next)
      if (changes.collections && Object.keys(changes.collections).length)
        // Copying the others is not a read: the operation recorded what it read of them.
        bridge.setCollections(
          writeCollections(untracked(bridge.getCollections()), changes.collections),
        )
    },
    reconcile: () => {
      bridge.deriveStructure()
    },
    keep: (keep) => bridge.agentSession?.keep(keep),
  }
}

/**
 * How an outcome reaches this bridge: its patches, its derived construction, its session record. For
 * whoever calls it, a plugin's tool included: a ramp it writes is graded as any other, and a receipt
 * it brings for one is refused.
 */
export const agentRuntime = (bridge: SceneOperations): AgentHostRuntime =>
  runtimeOf(bridge, (patches) => {
    bridge.applyPatch(withoutReceipts(patches, bridge.getNodes()))
  })

/**
 * The same for the outcome of one of core's own operations, whose ramps come with their ground. No
 * package export reaches it: only `registerOperationTool` decides that an outcome is core's.
 */
export const plannerRuntime = (bridge: SceneOperations): AgentHostRuntime =>
  runtimeOf(bridge, (patches) => {
    asPlanned(patches, () => bridge.applyPatch(patches))
  })
