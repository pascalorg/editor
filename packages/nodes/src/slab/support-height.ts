import {
  type AnyNode,
  getSlabElevationAtPoint,
  liftedManualSlab,
  pointInPolygon2D,
  type SlabNode,
} from '@pascal-app/core'

export function slabSupportHeightAt(
  slab: SlabNode,
  x: number,
  z: number,
  nodes: Readonly<Record<string, AnyNode>>,
): number | null {
  if (
    slab.polygon.length < 3 ||
    !pointInPolygon2D([x, z], slab.polygon, { includeBoundary: true }) ||
    (slab.holes ?? []).some(
      (hole) => hole.length >= 3 && pointInPolygon2D([x, z], hole, { includeBoundary: false }),
    )
  ) {
    return null
  }
  return getSlabElevationAtPoint(liftedManualSlab(nodes, slab), x, z)
}
