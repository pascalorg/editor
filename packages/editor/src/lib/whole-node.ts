import { type AnyNodeId, nodeRegistry, useScene } from '@pascal-app/core'

/** The node a part belongs to (a roof plane's roof), or null for a node that stands on its own. */
export function wholeOf(nodeId: string): AnyNodeId | null {
  const { nodes } = useScene.getState()
  const node = nodes[nodeId as AnyNodeId]
  const parentId = node?.parentId as AnyNodeId | null | undefined
  if (!node || !parentId || !nodes[parentId]) return null
  return nodeRegistry.forNode(node)?.parametrics?.partOfParent ? parentId : null
}
