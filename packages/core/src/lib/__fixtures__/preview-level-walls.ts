import { finishSteps } from '../../ingress/steps'
import { indexNodeRecordSteps } from '../../runtime/node-queries'
import type { AnyNode, SeparatorNode, WallNode } from '../../schema'
import type { SceneNodes } from '../structure-kernel'
import { createStructurePreview } from '../structure-preview'

/** What moving a level's walls, given as the gesture leaves all of them, makes of its surfaces. */
export function previewLevelWalls(levelId: string, nodes: SceneNodes) {
  // Frozen and read once, as the store keeps them.
  const own = Object.values(nodes).map((node) => Object.freeze(node))
  const scene = Object.fromEntries(own.map((node) => [node.id, node]))
  const preview = createStructurePreview(finishSteps(indexNodeRecordSteps(scene, Object.isFrozen)))
  return (walls: readonly WallNode[], separators?: readonly SeparatorNode[]) => {
    const given = [...walls, ...(separators ?? [])]
    const kinds = separators ? ['wall', 'separator'] : ['wall']
    return preview({
      create: given.filter((node) => !nodes[node.id]).map((node) => ({ node })),
      update: given
        .filter((node) => nodes[node.id] && nodes[node.id] !== node)
        .map((node) => ({ id: node.id, data: node as Partial<AnyNode> })),
      delete: own
        .filter(
          (node) =>
            node.parentId === levelId &&
            kinds.includes(node.type) &&
            !given.some(({ id }) => id === node.id),
        )
        .map((node) => node.id),
    }).filter(
      (patch) =>
        patch.op === 'update' && ['zone', 'ceiling', 'slab'].includes(nodes[patch.id]?.type ?? ''),
    )
  }
}
