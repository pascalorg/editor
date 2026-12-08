import { type AnyNode, floorplanNodeLevelIds, hidesDescendants } from '@pascal-app/core'

/**
 * A node draws in the plan unless it, or an ancestor whose flag reaches its
 * descendants, is hidden. A hidden Site keeps its buildings on the plan; see
 * `hidesDescendants`.
 */
export function isVisibleInFloorplan(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  levelId?: string,
): boolean {
  if (node.visible === false || (levelId && nodes[levelId]?.visible === false)) return false
  const seen = new Set<string>([node.id])
  let current: AnyNode | undefined = node.parentId ? nodes[node.parentId] : undefined
  while (current) {
    if (seen.has(current.id)) return true
    seen.add(current.id)
    const projected =
      current.type === 'level' &&
      levelId &&
      current.id !== levelId &&
      floorplanNodeLevelIds(node, nodes).includes(levelId)
    if (!projected && current.visible === false && hidesDescendants(current)) return false
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return true
}
