import {
  type AnyNode,
  buildRoofSegmentCoveringTriangles,
  isNativeRoof,
  isNativeRoofSegment,
  roofSegmentFrame,
} from '@pascal-app/core'

/** A segment of a roof as it is built, with its slopes, overhangs and trims. */
export function roofSegmentRainCover(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
) {
  const roof = node.parentId ? nodes[node.parentId] : undefined
  if (!roof || !isNativeRoof(roof) || !isNativeRoofSegment(node)) return []
  const { localToLevel } = roofSegmentFrame(roof, node)
  return buildRoofSegmentCoveringTriangles(
    roof,
    node,
    nodes as Readonly<Record<string, AnyNode>>,
  ).flatMap(({ vertices }) => vertices.map(localToLevel))
}
