import { planDeletedRampReleases, planRampWrite, rampsGoingWith } from '@pascal-app/core'
import type { SceneChanges } from '@pascal-app/core/agent-operations'
import type { AnyNode, AnyNodeId } from '@pascal-app/core/schema'
import { coreNodeKinds, parseRegisteredNode } from './parse-registered-node'
import type { Patch } from './scene-bridge'

type Nodes = Record<AnyNodeId, AnyNode>

export type FoldedPatch = {
  creates: Map<AnyNodeId, { node: AnyNode; parentId?: AnyNodeId }>
  updates: Map<AnyNodeId, Partial<AnyNode>>
  deletes: Set<AnyNodeId>
}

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
 * A ramp brings its ground with it where its operation stands: an edit of its profile regrades, and
 * its deletion gives the ground back. Terrain the patch writes after that is laid over it.
 */
export function foldPatches(
  nodes: Nodes,
  patches: readonly Patch[],
  parsed: ReadonlyMap<number, AnyNode>,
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

  for (const [index, patch] of patches.entries()) {
    if (patch.op === 'create') {
      const node = parsed.get(index)!
      creates.set(node.id, { node, parentId: patch.parentId })
      if (!coreNodeKinds.has(node.type))
        pluginInputs.set(node.id, { ...patch.node, id: node.id, parentId: node.parentId })
      deletes.delete(node.id)
    } else if (patch.op === 'update') {
      // A write that carries the ramp's own receipt carries its ground too.
      const regraded =
        nodes[patch.id]?.type !== 'ramp' || creates.has(patch.id) || 'terrainEffect' in patch.data
          ? null
          : planRampWrite(patch.id, patch.data, patchedNodes(nodes, folded))
      if (regraded) grade(regraded, index)
      else update(patch.id, patch.data, index)
    } else if (patch.op === 'delete') {
      if (rampsGoingWith(nodes, new Set([patch.id])).length)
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
