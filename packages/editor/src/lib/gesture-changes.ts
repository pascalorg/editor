import { type AnyNode, type AnyNodeId, authoredProjection, useScene } from '@pascal-app/core'
import { nodeWith } from './node-with'

// Someone else can edit what a gesture holds. A gesture writes the fields it changed onto the node
// as it stands at the release: every other field, and every other key of a changed record, is theirs.

type Fields = Record<string, unknown>

/** Taking a point through a host's frame and back moves it by less than this. */
const NOISE = 1e-9

/** A refresh or the click's own pick can change the proposal under a stationary pointer.
 * Keep the earlier check until the click compares them. Only a revision change needs the keys. */
export function checkedProposal() {
  type Point = readonly number[] | undefined
  let last: { at: Point; nodes: object; key: () => unknown } | undefined
  return (at: Point, key: () => unknown, click = false) => {
    const { nodes } = useScene.getState()
    const before = last
    const compare = before && before.nodes !== nodes && (!at || !before.at || same(before.at, at))
    if (!compare || click) last = { at, nodes, key }
    return click && compare && !same(before.key(), key())
  }
}

/** Whether two values say the same, but for what arithmetic leaves behind. */
export function same(a: unknown, b: unknown, noise = NOISE): boolean {
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < noise
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const [before, after] = [a as Fields, b as Fields]
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every((key) =>
    same(before[key], after[key], noise),
  )
}

const isRecord = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The fields `next` holds differently from `previous`; a dropped field reads as undefined. */
export function changedFields(previous: AnyNode, next: AnyNode): Partial<AnyNode> {
  const before = previous as Fields
  const after = next as Fields
  return Object.fromEntries(
    [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((key) => !same(before[key], after[key]))
      .map((key) => [key, after[key]]),
  )
}

/**
 * Whether `patch`, made from `start`, is over a field someone else changed as well. A value that
 * only follows from another node, as a bound height does, is no edit of theirs.
 */
export function isTheirs(start: AnyNode, patch: Partial<AnyNode>, current: AnyNode): boolean {
  if (start === current) return false
  const get = (id: string) => useScene.document.get(id as AnyNodeId)
  const authored = (key: string, node: AnyNode) =>
    authoredProjection(key, (node as Fields)[key], node, get)
  return Object.entries(patch).some(([key, ours]) => {
    const [was, now] = [authored(key, start), authored(key, current)]
    if (same((start as Fields)[key], ours) || same(was, now)) return false
    // Edits that do not meet come to the same whichever is made last.
    return !same(merge(was, ours, now), merge(was, now, ours))
  })
}

/** The fields of `patch` that say something else than `node` does. */
export function newFields(node: AnyNode, patch: Partial<AnyNode>): Partial<AnyNode> {
  return Object.fromEntries(
    Object.entries(patch).filter(([key, value]) => !same((node as Fields)[key], value)),
  )
}

/** A value edited twice from `start`: of untagged records, `ours` for the keys we changed. */
function merge(start: unknown, ours: unknown, theirs: unknown): unknown {
  if (!isRecord(start) || !isRecord(ours) || !isRecord(theirs)) return ours
  if ([start, ours, theirs].some((side) => 'kind' in side)) return ours
  const merged = { ...theirs }
  for (const key of new Set([...Object.keys(start), ...Object.keys(ours)])) {
    if (same(start[key], ours[key])) continue
    if (key in ours) merged[key] = merge(start[key], ours[key], theirs[key])
    else delete merged[key]
  }
  return merged
}

/**
 * `patch`, made from `start`, for the node as it stands now: only what it changed. A tagged record
 * (one with a `kind`) is one value, never a mix of two.
 */
export function rebasePatch(
  start: AnyNode,
  patch: Partial<AnyNode>,
  current: AnyNode,
): Partial<AnyNode> {
  if (start === current) return patch
  const from = start as Fields
  const now = current as Fields
  const rebased: Fields = {}
  for (const [key, value] of Object.entries(patch)) {
    if (same(from[key], value)) continue
    rebased[key] = merge(from[key], value, now[key])
  }
  return rebased as Partial<AnyNode>
}

/**
 * The node a release plans from: as it stands now, with the gesture's own fields as they were when
 * it began, so a plan still measures the whole gesture.
 */
export function rebaseStart(start: AnyNode, patch: Partial<AnyNode>, current: AnyNode): AnyNode {
  if (start === current) return start
  const from = start as Fields
  const own = Object.keys(patch).filter((key) => key in from)
  return nodeWith(current, Object.fromEntries(own.map((key) => [key, from[key]])))
}
