import type { AnyNode, AnyNodeId, GeometryContext, LawnNode } from '@pascal-app/core'
import { siteContextNodes } from '../shared/site-context'

export function lawnContextNodes(
  node: LawnNode,
  ctx?: Partial<GeometryContext>,
): Record<string, AnyNode> {
  const parent =
    ctx?.parent ??
    (node.parentId
      ? (ctx?.sceneNodes?.[node.parentId as AnyNodeId] ??
        ctx?.resolve?.(node.parentId as AnyNodeId))
      : undefined)
  // Spreading the geometry context would eagerly resolve every site sibling.
  return siteContextNodes(node, {
    parent,
    sceneNodes: ctx?.sceneNodes,
    frameNodes: ctx?.frameNodes,
    resolve: ctx?.resolve,
    byKind: ctx?.byKind,
  })
}
