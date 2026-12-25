import { type AnyNode, type ConstructionDrawingType, nodeRegistry } from '@pascal-app/core'
import { getFloorplanNodeExtension } from './floorplan-extension'

export function resolveNodeForDrawingType(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  drawingType: ConstructionDrawingType,
): AnyNode | null {
  const extension = getFloorplanNodeExtension(nodeRegistry.forNode(node))
  return extension?.resolveForDrawing
    ? extension.resolveForDrawing({ node, nodes, drawingType })
    : node
}
