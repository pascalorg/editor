import { copyRecord, finishSteps } from '../ingress/steps'
export type RetiredSceneNodeMigration<TNode> = {
  nodes: Record<string, TNode>
  removedNodeIds: ReadonlySet<string>
}

export function removeRetiredDrawingSheetNodes<TNode>(
  nodes: Record<string, TNode>,
): RetiredSceneNodeMigration<TNode> {
  return finishSteps(removeRetiredDrawingSheetNodesSteps(nodes))
}
export function* removeRetiredDrawingSheetNodesSteps<TNode>(nodes: Record<string, TNode>) {
  const removedNodeIds = new Set<string>()
  for (const id in nodes) {
    yield
    if ((nodes[id] as { type?: unknown })?.type === 'drawing-sheet') removedNodeIds.add(id)
  }
  if (removedNodeIds.size === 0) return { nodes, removedNodeIds }

  const migratedNodes = yield* copyRecord(nodes)
  for (const id of removedNodeIds) delete migratedNodes[id]

  for (const id in migratedNodes) {
    yield
    if (!Object.hasOwn(migratedNodes, id)) continue
    const node = migratedNodes[id]!
    if (!(node !== null && typeof node === 'object' && !Array.isArray(node))) continue
    const children = (node as { children?: unknown }).children
    if (!Array.isArray(children)) continue
    if (!children.some((childId) => typeof childId === 'string' && removedNodeIds.has(childId))) {
      continue
    }
    migratedNodes[id] = {
      ...node,
      children: children.filter(
        (childId) => !(typeof childId === 'string' && removedNodeIds.has(childId)),
      ),
    }
  }

  return { nodes: migratedNodes, removedNodeIds }
}
