import { draftOf, untracked } from '../runtime/reader'
import type { AnyNode } from '../schema'
import type { NodeWrite, SceneNodes } from './types'

/**
 * What writes leave of the nodes they name, for a guard to read by id: each node as it would stand,
 * with its own host. Their parents' `children` stay as they were, so a guard on a detached scene
 * records only what it asks for, and two calls that each add to one level do not conflict over it.
 */
export type StagedWrites = {
  nodes: SceneNodes
  /** Ids the writes create, those of a standing node they delete and make again included. */
  created: ReadonlySet<string>
  /** The fields the writes set on each node they update. */
  fields: ReadonlyMap<string, ReadonlySet<string>>
}

export function stageWrites(nodes: SceneNodes, writes: readonly NodeWrite[]): StagedWrites {
  const next = draftOf(nodes as Record<string, AnyNode>)
  const created = new Set<string>()
  const fields = new Map<string, Set<string>>()
  for (const write of writes) {
    if (write.op === 'create') {
      const { node, parentId } = write
      next[node.id] = parentId ? ({ ...node, parentId } as AnyNode) : node
      created.add(node.id)
    } else if (write.op === 'delete') delete next[write.id]
    else {
      const node = next[write.id]
      if (!node) continue
      // A plain copy: what this node holds besides is nothing a guard has read.
      next[write.id] = { ...untracked(node), ...write.data } as AnyNode
      const set = fields.get(write.id) ?? new Set()
      for (const key of Object.keys(write.data)) set.add(key)
      fields.set(write.id, set)
    }
  }
  return { nodes: next, created, fields }
}
