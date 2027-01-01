/** The strip a street holds clear: its half width, its bounds, and its centre line as segments. */
export type RoadCorridor = {
  hw: number
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  segs: Array<[number, number, number, number]>
}

/** What stands beside the asphalt before a plot may begin: the sidewalk, its skirt and a setback. */
const VERGE = 1.45 + 0.08 + 1

function pointSegDist(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax
  const dz = bz - az
  const len2 = dx * dx + dz * dz
  if (len2 < 1e-8) return Math.hypot(px - ax, pz - az)
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2))
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz))
}

/** The circumcircle covers every corner of a rotated plot, including its setback. */
export function intersectsRoadCorridor(
  roads: readonly RoadCorridor[],
  x: number,
  z: number,
  radius: number,
): boolean {
  return roads.some(
    (road) =>
      x >= road.minX - radius &&
      x <= road.maxX + radius &&
      z >= road.minZ - radius &&
      z <= road.maxZ + radius &&
      road.segs.some(
        ([ax, az, bx, bz]) => pointSegDist(x, z, ax, az, bx, bz) - road.hw < radius + VERGE,
      ),
  )
}
