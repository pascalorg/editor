import { draftOf } from '../runtime/reader'
import type { AnyNode } from '../schema'
import type { SceneChanges, SceneNodes } from './types'

/**
 * A trial scene an operation revises field by field before it answers. Reading it by id records
 * those nodes only and revising a node reads none of its other fields, so on a detached scene an
 * edit elsewhere never invalidates the plan.
 */
export type SceneDraft = {
  readonly nodes: Record<string, AnyNode>
  /** Writes fields of one node; a field given as `undefined` is removed. */
  revise(id: string, data: Partial<AnyNode>): void
  /** One field-level update per node whose revised fields differ from the scene's. */
  updates(): NonNullable<SceneChanges['update']>
}

type Fields = Record<string, unknown>

export function sceneDraft(nodes: SceneNodes): SceneDraft {
  const draft = draftOf(nodes as Record<string, AnyNode>)
  const revised = new Map<string, Set<string>>()
  return {
    nodes: draft,
    revise(id, data) {
      const next = draftOf(draft[id] as unknown as Fields)
      const fields = revised.get(id) ?? new Set<string>()
      for (const [field, value] of Object.entries(data)) {
        if (value === undefined) delete next[field]
        else next[field] = value
        fields.add(field)
      }
      revised.set(id, fields)
      draft[id] = next as unknown as AnyNode
    },
    updates: () =>
      [...revised].flatMap(([id, fields]) => {
        const [before, after] = [nodes[id], draft[id]] as unknown as [Fields, Fields]
        const data = Object.fromEntries(
          [...fields]
            .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
            .map((field) => [field, after[field]]),
        )
        return Object.keys(data).length ? [{ id, data: data as Partial<AnyNode> }] : []
      }),
  }
}
