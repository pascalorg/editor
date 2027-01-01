import {
  planDeletedRampReleases,
  planRampCreation,
  planRampWrite,
  rampsGoingWith,
  ungradedRampRefusal,
} from '@pascal-app/core'
import type { NodeWrite, SceneChanges } from '@pascal-app/core/agent-operations'
import { refuse } from '@pascal-app/core/agent-tools'
import type { AnyNode, AnyNodeId, RampNode } from '@pascal-app/core/schema'
import { coreNodeKinds, parseRegisteredNode } from './parse-registered-node'
import type { Patch } from './scene-bridge'
import { refuseGroundWrites } from './write-guards'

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

/** What a patch asks for, in the order it asks, and the patch each write comes from. */
function requestedWrites(patches: readonly Patch[], parsed: ReadonlyMap<number, AnyNode>) {
  const writes: NodeWrite[] = []
  const patchOf: number[] = []
  for (const [index, patch] of patches.entries()) {
    if (patch.op === 'upsert_material') continue
    patchOf.push(index)
    if (patch.op === 'create')
      writes.push({ op: 'create', node: parsed.get(index)!, parentId: patch.parentId })
    else if (patch.op === 'update') writes.push({ op: 'update', id: patch.id, data: patch.data })
    else writes.push({ op: 'delete', id: patch.id })
  }
  return { writes, patchOf }
}

function refuseUngraded(fields: object, id: string, patchIndex: number) {
  const refusal = ungradedRampRefusal(fields)
  if (refusal) refuse('invalid_input', refusal, { id, patchIndex })
}

/**
 * A patch's operations folded into one write per node, in their order: what the store receives at
 * once. `parsed` holds each create as its schema read it, by its index in the patch.
 *
 * A ramp brings its ground with it where its operation stands: its creation and an edit of its
 * profile grade, and its deletion gives the ground back. Terrain the patch writes after that is laid
 * over it.
 *
 * `planned` is for changes that a core operation made (`asPlanned`): a ramp that comes with the
 * receipt of its ground has that ground beside it. In any other patch a receipt is dropped, never
 * believed.
 *
 * A Terrain v1 site is kept from what only v2 holds after every operation as it is asked for, whether
 * any of it grades or not: nothing passes through one on its way to another site or to its deletion.
 * Then from ramps and their ground as each ramp is made, and over all that is left to write.
 */
export function foldPatches(
  nodes: Nodes,
  patches: readonly Patch[],
  parsed: ReadonlyMap<number, AnyNode>,
  planned = false,
): FoldedPatch {
  const { writes: requested, patchOf } = requestedWrites(patches, parsed)
  // A plan writes each node once, for the store to receive together: it has no states between.
  refuseGroundWrites(nodes, requested, (write) => patchOf[write] ?? 0, { eachWrite: !planned })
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
  // The patch that last moved ground, where a ramp did.
  let gradedAt: number | undefined
  const grade = (ground: SceneChanges, index: number) => {
    gradedAt = index
    for (const { node, parentId } of ground.create ?? [])
      creates.set(node.id as AnyNodeId, { node, parentId: parentId as AnyNodeId | undefined })
    for (const { id, data } of ground.update ?? []) update(id as AnyNodeId, data, index)
  }

  const release = (id: AnyNodeId, index: number) => {
    for (const ground of planDeletedRampReleases([id], patchedNodes(nodes, folded)))
      grade(ground, index)
  }

  const isRamp = (id: AnyNodeId) => (creates.get(id)?.node ?? nodes[id])?.type === 'ramp'
  const graded = (fields: object) => planned && 'terrainEffect' in fields

  for (const [index, patch] of patches.entries()) {
    if (patch.op === 'create') {
      const node = parsed.get(index)!
      if (node.type === 'ramp' && !graded(node)) {
        refuseUngraded(patch.node, node.id, index)
        refuseGroundWrites(nodes, [{ op: 'create', node }], () => index)
        // A ramp that stands under this id gives its ground back first.
        release(node.id, index)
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
      refuseUngraded(patch.data, patch.id, index)
      const { terrainEffect: _, ...data } = patch.data as Partial<RampNode>
      const regraded = planRampWrite(patch.id, data, patchedNodes(nodes, folded))
      if (regraded) grade(regraded, index)
      else if (Object.keys(data).length) update(patch.id, data, index)
    } else if (patch.op === 'delete') {
      if (isRamp(patch.id) || rampsGoingWith(nodes, new Set([patch.id])).length)
        release(patch.id, index)
      deletes.add(patch.id)
      creates.delete(patch.id)
      pluginInputs.delete(patch.id)
      updates.delete(patch.id)
    }
  }
  const last = gradedAt
  if (last !== undefined && !planned) {
    const writes: NodeWrite[] = [
      ...[...deletes].map((id) => ({ op: 'delete' as const, id })),
      ...[...creates.values()].map(({ node, parentId }) => ({
        op: 'create' as const,
        node,
        parentId,
      })),
      ...[...updates].map(([id, data]) => ({ op: 'update' as const, id, data })),
    ]
    refuseGroundWrites(nodes, writes, () => last)
  }
  return folded
}
