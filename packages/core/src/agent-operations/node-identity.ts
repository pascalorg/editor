import { refuse } from '../agent-tools/refusal'
import { wouldCreateHierarchyCycle } from '../lib/hierarchy'
import { untracked } from '../runtime/reader'
import type { AnyNode, AnyNodeId } from '../schema'

/**
 * What an update may not do to a node's place in the graph, the same for every surface that writes
 * one (`update_node`, `apply_patch`): each words the refusal its own way from this one check.
 */
export type IdentityBreach = {
  code: 'identity_change' | 'immutable_field' | 'invalid_parent'
  message: string
}

/**
 * Fields an update may restate but not change: `id` and `type` are the node's
 * identity, `object` and `children` its place in the graph. `parentId` stays
 * writable, checked by `parentChangeBreach`: the store reconciles both parents' `children`.
 */
const IMMUTABLE_FIELDS = [
  ['id', 'identity_change'],
  ['type', 'identity_change'],
  ['object', 'immutable_field'],
  ['children', 'immutable_field'],
] as const

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** The identity field `data` would change on `current`, or null when it changes none. */
export function identityFieldBreach(
  current: AnyNode,
  data: Readonly<Record<string, unknown>>,
): IdentityBreach | null {
  for (const [field, code] of IMMUTABLE_FIELDS) {
    if (!(field in data)) continue
    const before = (current as Record<string, unknown>)[field]
    if (!sameValue(data[field], before))
      return {
        code,
        message: `update cannot change "${field}" of "${current.id}" (${JSON.stringify(before)} → ${JSON.stringify(data[field])}). Create a new node, delete the old one, or reparent children through their own parentId.`,
      }
  }
  return null
}

/** Whether `data` moves the node under another parent. */
export const changesParent = (current: AnyNode, data: Readonly<Record<string, unknown>>): boolean =>
  'parentId' in data && (data.parentId ?? null) !== (current.parentId ?? null)

/**
 * Why `data` may not move `current` under the parent it names: a cycle, no such node, or a node
 * that holds no children. Null when it may, or when the parent stays. `at` reads the scene as the
 * writes before this one leave it.
 */
export function parentChangeBreach(
  current: AnyNode,
  data: Readonly<Record<string, unknown>>,
  at: (id: string) => AnyNode | undefined,
): IdentityBreach | null {
  if (!changesParent(current, data)) return null
  const refused = (why: string): IdentityBreach => ({
    code: 'invalid_parent',
    message: `update cannot move "${current.id}" under ${JSON.stringify(data.parentId)}: ${why}.`,
  })
  const parentId = typeof data.parentId === 'string' ? (data.parentId as AnyNodeId) : null
  if (wouldCreateHierarchyCycle(current.id as AnyNodeId, parentId, at))
    return refused('it would create a hierarchy cycle')
  const parent = parentId ? at(parentId) : undefined
  // Whether a node holds children is its kind's, not a read of the list others may add to.
  if (!(parent && Array.isArray((untracked(parent) as { children?: unknown }).children)))
    return refused(parent ? `a ${parent.type} holds no children` : 'no such node')
  return null
}

/** Refuses an update that would change what a node is or put it where no node may stand. */
export function guardNodeIdentity(
  nodes: Readonly<Record<string, AnyNode>>,
  current: AnyNode,
  data: Readonly<Record<string, unknown>>,
): void {
  const breach =
    identityFieldBreach(current, data) ?? parentChangeBreach(current, data, (id) => nodes[id])
  if (breach) refuse(breach.code, breach.message, { id: current.id })
}
