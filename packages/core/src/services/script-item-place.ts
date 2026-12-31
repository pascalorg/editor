import type { AnyNode, ItemNode } from '../schema'
import { modelInLevel } from './item-space'

/**
 * Where a script item's own model space stands in its level: maps a point of its manifest (its
 * bounds, parts, surfaces) to the level's frame, through the corrective asset pose and the item's
 * node pose the renderer applies. Undefined where the bounds cannot be resolved.
 */
export function scriptItemToLevel(
  node: ItemNode,
  nodes: Record<string, AnyNode>,
): ((point: [number, number, number]) => [number, number, number]) | undefined {
  return modelInLevel(node, nodes)?.toLevel
}
