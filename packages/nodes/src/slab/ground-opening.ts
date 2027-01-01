import type { AnyNode, SlabNode } from '@pascal-app/core'
import type { GroundOpening, GroundOpeningContext } from '@pascal-app/viewer'

/**
 * A recessed slab is a pit: the Site is drawn open over its outline, and a walker stands on the slab
 * in it. Holes take that floor away: it is an opening for the eye only then, unless the kind that
 * put it there has a floor of its own.
 */
export function slabGroundOpenings(
  node: AnyNode,
  { levelY }: GroundOpeningContext,
): GroundOpening[] {
  const { recessed, visible, holes, polygon, parentId, elevation } = node as SlabNode
  if (recessed !== true || visible === false || holes.length > 0) return []
  return [{ outline: polygon, floor: levelY(parentId) + elevation }]
}
