import {
  planDeletedRampReleases,
  planRampCreation,
  planRampWrite,
  rampsGoingWith,
} from '@pascal-app/core'
import type { SceneChanges } from '@pascal-app/core/agent-operations'
import type { AnyNode, AnyNodeId, RampNode } from '@pascal-app/core/schema'
import { coreNodeKinds, parseRegisteredNode } from './parse-registered-node'
import type { Patch } from './scene-bridge'

type Nodes = Record<AnyNodeId, AnyNode>

export type FoldedPatch = {
  creates: Map<AnyNodeId, { node: AnyNode; parentId?: AnyNodeId }>
  updates: Map<AnyNodeId, Partial<AnyNode>>
  deletes: Set<AnyNodeId>
}

export type PatchOrigin = { planned?: boolean }

/** The scene as a patch leaves it, for the deletion and ramp planners. */
export function patchedNodes(
  nodes: Nodes,
  { creates, updates, deletes }: Pick<FoldedPatch, 'creates' | 'updates'> & Partial<FoldedPatch>,
): Nodes {
  const next = { ...nodes }
  for (const [id, data] of updates) next[id] = { ...next[id], ...data } as AnyNode
  for (const [id, { node }] of creates) next[id] = node
  for (const id of deletes ?? []) delete next[id]
  return next
}

/**
 * A patch's operations folded into one write per node, in their order: what the store receives at
 * once. `parsed` holds each create as its schema read it, by its index in the patch.
 *
 * A ramp brings its ground with it where its operation stands: its creation and an edit of its
 * profile grade, and its deletion gives the ground back. Terrain the patch writes after that is laid
 * over it.
 *
 * `planned` is for changes that a core operation made: a ramp that comes with the receipt of its
 * ground has that ground beside it. In any other patch a receipt is dropped, never believed.
 */
export function foldPatches(
  nodes: Nodes,
  patches: readonly Patch[],
  parsed: ReadonlyMap<number, AnyNode>,
  { planned = false }: PatchOrigin = {},
): FoldedPatch {
  const folded: FoldedPatch = { creates: new Map(), updates: new Map(), deletes: new Set() }
  const { creates, updates, deletes } = folded
  // A plugin schema may transform its input, so a plugin node created and then
  // updated in one patch is re-parsed from its raw input, never from parsed output.
  const pluginInputs = new Map<AnyNodeId, Record<string, unknown>>()

  const update = (id: AnyNodeId, data: Partial<AnyNode>, index: number) => {
    const created = creates.get(id)
    if (!created) {
      updates.set(id, { ...updates.get(id), ...data } as Partial<AnyNode>)
      return
    }
    const pluginInput = pluginInputs.get(id)
    if (pluginInput) {
      const input = { ...pluginInput, ...data }
      const res = parseRegisteredNode(input)
      if (!res.success) {
        throw new Error(
          `invalid patch: patches[${index}] update node failed schema: ${res.error.message}`,
        )
      }
      pluginInputs.set(id, input)
      created.node = res.data
    } else created.node = { ...created.node, ...data } as AnyNode
    if (data.parentId !== undefined) created.parentId = data.parentId as AnyNodeId
  }
  const grade = (ground: SceneChanges, index: number) => {
    for (const { node, parentId } of ground.create ?? [])
      creates.set(node.id as AnyNodeId, { node, parentId: parentId as AnyNodeId | undefined })
    for (const { id, data } of ground.update ?? []) update(id as AnyNodeId, data, index)
  }

  const isRamp = (id: AnyNodeId) => (creates.get(id)?.node ?? nodes[id])?.type === 'ramp'
  const graded = (fields: object) => planned && 'terrainEffect' in fields

  for (const [index, patch] of patches.entries()) {
    if (patch.op === 'create') {
      const node = parsed.get(index)!
      if (node.type === 'ramp' && !graded(node)) {
        // The place it is given back to, if the patch took it out before.
        deletes.delete(node.id)
        const { terrainEffect: _, ...ramp } = node
        grade(planRampCreation(ramp as RampNode, patchedNodes(nodes, folded)), index)
        continue
      }
      creates.set(node.id, { node, parentId: patch.parentId })
      if (!coreNodeKinds.has(node.type))
        pluginInputs.set(node.id, { ...patch.node, id: node.id, parentId: node.parentId })
      deletes.delete(node.id)
    } else if (patch.op === 'update') {
      if (!isRamp(patch.id) || graded(patch.data)) {
        update(patch.id, patch.data, index)
        continue
      }
      const { terrainEffect: _, ...data } = patch.data as Partial<RampNode>
      const regraded = planRampWrite(patch.id, data, patchedNodes(nodes, folded))
      if (regraded) grade(regraded, index)
      else update(patch.id, data, index)
    } else if (patch.op === 'delete') {
      if (isRamp(patch.id) || rampsGoingWith(nodes, new Set([patch.id])).length)
        for (const ground of planDeletedRampReleases([patch.id], patchedNodes(nodes, folded)))
          grade(ground, index)
      deletes.add(patch.id)
      creates.delete(patch.id)
      pluginInputs.delete(patch.id)
      updates.delete(patch.id)
    }
  }
  return folded
}
