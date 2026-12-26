import type { AnyNode, CeilingNode, SlabNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'

/** Older scenes mark generated boundaries with autoFromWalls. */
export const automaticBoundary = (node: SlabNode | CeilingNode) =>
  node.boundary === 'auto' || node.autoFromWalls === true

/**
 * The rooms whose construction a derived surface IS, among `plates` (the level's floor plates as
 * they stand after the edit): a ceiling's room, and the rooms a plate is the floor of. A shared base
 * plate also lists the rooms that stand on plates of their own (a porch or deck a step down, a raised
 * platform), but it is not their floor, so losing it leaves theirs. Without this, deleting the house's
 * plate took every porch and deck floor on the level with it.
 */
export function surfaceIntentZoneIds(
  node: SlabNode | CeilingNode,
  plates: readonly AnyNode[],
): string[] {
  const ids = [
    ...new Set(isNativeSlab(node) ? (node.zoneIds ?? []) : node.zoneId ? [node.zoneId] : []),
  ]
  if (!isNativeSlab(node) || node.plateRole !== 'base') return ids
  const own = new Set(
    plates.flatMap((plate) =>
      isNativeSlab(plate) && plate.id !== node.id && plate.plateRole && plate.plateRole !== 'base'
        ? (plate.zoneIds ?? [])
        : [],
    ),
  )
  return ids.filter((id) => !own.has(id))
}
