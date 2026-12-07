import type { AnyNode } from '@pascal-app/core'
import { normalizeScene } from '@pascal-app/core/scene-migrations'

export function loadScene(nodes: Record<string, unknown>): Record<string, AnyNode> {
  const rootNodeIds = Object.entries(nodes)
    .filter(([, node]) => !(node as AnyNode).parentId)
    .map(([id]) => id)
  return normalizeScene({ nodes, rootNodeIds }).scene.nodes as Record<string, AnyNode>
}
