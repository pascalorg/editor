import { type AnyNode, type AnyNodeId, nodeRegistry } from '@pascal-app/core'
import { wallReason } from './wall-edit'

type Update = { id: AnyNodeId; data: Partial<AnyNode> }

/**
 * An edit of nodes with what stands on them: slid along to stay on them, by the kind's own `carry`.
 * Where that has no room left it says what needs it, and the edit may not be written.
 */
export function carriedEdit(
  update: readonly Update[],
  nodes: Readonly<Record<string, AnyNode>>,
): { update: Update[]; refusal: string | null } {
  const carried: Update[] = []
  for (const { id, data } of update) {
    const node = nodes[id]
    const own = node && nodeRegistry.forNode(node)?.carry?.(node, { ...node, ...data }, nodes)
    if (!own) continue
    if ('needs' in own) return { update: [...update], refusal: wallReason(own) }
    carried.push(...own)
  }
  return { update: [...update, ...carried], refusal: null }
}
