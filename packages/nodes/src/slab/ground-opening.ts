import type { AnyNode, SlabNode } from '@pascal-app/core'
import type { GroundOpening, GroundOpeningContext } from '@pascal-app/viewer'
import { pitFloorY } from '../site/pit-floor'
import { recessedGroundRing } from '../site/recessed-slab-ground-holes'

/**
 * A recessed slab is a pit: the Site is drawn open over it (`recessedGroundRing`), and a walker
 * stands on the slab in it. Holes take that floor away: it is an opening for the eye only then,
 * unless the kind that put it there has a floor of its own.
 */
export function slabGroundOpenings(
  node: AnyNode,
  { nodes }: GroundOpeningContext,
): GroundOpening[] {
  const slab = node as SlabNode
  if (slab.recessed !== true || slab.holes.length > 0) return []
  const outline = recessedGroundRing(nodes, slab)
  return outline ? [{ outline, floor: pitFloorY(nodes, slab) }] : []
}
