import type { AnyNode } from '../schema/types'
import type { IntentGet } from './derived'

export function ancestorOfKind(
  get: IntentGet,
  node: AnyNode | undefined,
  kind: string,
): string | undefined {
  const seen = new Set<string>()
  while (node && !seen.has(node.id)) {
    if (node.type === kind) return node.id
    seen.add(node.id)
    node = node.parentId ? get(node.parentId) : undefined
  }
  return undefined
}
