import { footprintLift } from '../lib/floor-foundation-datum'
import { wallSupportForNodes } from '../lib/opening-floor-datum'
import type { AnyNode } from '../schema'
import { isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import { getWallPlaneTop } from '../services/storey'
import { wallOverlapsSlabFootprint } from '../systems/slab/slab-support'

/**
 * Walls standing on a lifted footprint whose stored height equals the storey-plane
 * follow height become plane-bound. Only base plates this load created from legacy
 * slabs qualify: a scene saved with its base plates already has authored wall
 * heights, and loading must keep them.
 */
export function migrateFootprintFollowing(
  nodes: Record<string, AnyNode>,
  saved: Readonly<Record<string, AnyNode>>,
): Record<string, AnyNode> {
  const bases = Object.values(nodes).filter(
    (node) =>
      isNativeSlab(node) &&
      node.plateRole === 'base' &&
      !(isNativeSlab(saved[node.id]) && (saved[node.id] as typeof node).plateRole === 'base') &&
      Math.abs(footprintLift(nodes, node)) > 1e-6,
  )
  if (!bases.length) return nodes
  let result = nodes
  for (const wall of Object.values(nodes)) {
    if (
      !isNativeWall(wall) ||
      wall.top ||
      wall.height === undefined ||
      wall.supportSlabId === 'ground' ||
      !bases.some(
        (base) =>
          isNativeSlab(base) &&
          base.parentId === wall.parentId &&
          wallOverlapsSlabFootprint(wall, base.polygon),
      )
    )
      continue
    const following =
      getWallPlaneTop(wall, wall.parentId!, nodes) - wallSupportForNodes(wall, nodes).elevation
    if (Math.abs(following - wall.height) > 1e-6) continue
    const { height: _height, ...next } = wall
    if (result === nodes) result = { ...nodes }
    result[wall.id] = next
  }
  return result
}
