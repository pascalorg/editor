import {
  type AnyNode,
  hasNodeQueries,
  queryNodes,
  type RoofVentNode,
  roofVentType,
} from '@pascal-app/core'

export function placeRoofVent<N extends RoofVentNode>(
  node: N,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  const type = roofVentType(
    node.shapeSource.recipeId,
    (id) => nodes[id],
    hasNodeQueries(nodes) ? queryNodes(nodes, { type: 'element-type' }) : undefined,
  )
  return {
    node: { ...node, typeId: type.id },
    creates: nodes[type.id] ? [] : [{ node: type, parentId: null }],
  }
}
