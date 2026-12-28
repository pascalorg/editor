import type { AnyNode } from '../schema/types'
import { areSemanticValuesEqual } from '../utils/semantic-equal'

const FINISH_FIELDS = new Set(['material', 'materialPreset', 'slots'])

// An old scene can hold anything here, null too.
const holdsNodes = (node: AnyNode) =>
  'children' in node && !!node.children && node.children.length !== 0

/**
 * Whether an edit only painted a node: nothing that stands on it or is measured from it can have
 * moved. A node with children is never sure, their order is not one of its fields.
 */
export function isFinishEdit(before: AnyNode | undefined, after: AnyNode | undefined): boolean {
  if (!before || !after || before === after || holdsNodes(before) || holdsNodes(after)) return false
  const a = before as unknown as Record<string, unknown>
  const b = after as unknown as Record<string, unknown>
  let painted = false
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[key] === b[key] || areSemanticValuesEqual(a[key], b[key])) continue
    if (!FINISH_FIELDS.has(key)) return false
    painted = true
  }
  return painted
}
