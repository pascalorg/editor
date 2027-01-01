import { intersection, type Ring, union } from '@pascal-app/core'

/**
 * The rings the ground is drawn open over: the `cuts` in it, and what a house covers of it or has a
 * floor under (`covered`), kept within the lot, as a hole past its line breaks the triangulation.
 */
export function openGroundRings(
  cuts: Ring[],
  covered: readonly Ring[],
  polygon: Ring | null | undefined,
): Ring[] {
  if (covered.length === 0 || !polygon || polygon.length < 3) return cuts
  const inLot = intersection(union(covered), polygon)
  const open = inLot.filter(({ holes }) => holes.length === 0).map(({ outer }) => outer)
  return open.length > 0 ? [...cuts, ...open] : cuts
}
