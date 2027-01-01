import type { SlabNode } from '../schema'
import { pointInPolygon } from '../systems/slab/slab-support'
import type { SlabTerrainFrame } from './slab-terrain'
import { surfaceHeightAt } from './terrain-field'

export function insideSlab(x: number, z: number, polygon: [number, number][], slab: SlabNode) {
  return (
    pointInPolygon(x, z, polygon) &&
    !(slab.holes ?? []).some((hole) => hole.length >= 3 && pointInPolygon(x, z, hole))
  )
}

/** Split the ray wherever its plan point enters/leaves the footprint or a hole. */
function slabRayIntervals(
  origin: [number, number, number],
  direction: [number, number, number],
  polygon: [number, number][],
  slab: SlabNode,
): Array<[number, number]> {
  const [ox, , oz] = origin
  const [dx, , dz] = direction
  const cuts = new Set([0])
  for (const ring of [polygon, ...(slab.holes ?? [])]) {
    for (const [i, a] of ring.entries()) {
      const b = ring[(i + 1) % ring.length]
      if (!b) continue
      const ex = b[0] - a[0]
      const ez = b[1] - a[1]
      const denominator = dx * ez - dz * ex
      if (Math.abs(denominator) < 1e-12) {
        if (Math.abs((a[0] - ox) * dz - (a[1] - oz) * dx) > 1e-9) continue
        const lengthSquared = dx * dx + dz * dz
        if (lengthSquared < 1e-18) continue
        for (const [x, z] of [a, b]) {
          const t = ((x - ox) * dx + (z - oz) * dz) / lengthSquared
          if (t >= 0) cuts.add(t)
        }
        continue
      }
      const t = ((a[0] - ox) * ez - (a[1] - oz) * ex) / denominator
      const u = ((a[0] - ox) * dz - (a[1] - oz) * dx) / denominator
      if (t >= 0 && u >= 0 && u <= 1) cuts.add(t)
    }
  }
  const sorted = [...cuts].sort((a, b) => a - b)
  const intervals: Array<[number, number]> = []
  for (const [i, start] of sorted.entries()) {
    const end = sorted[i + 1]
    if (end === undefined || end <= start) continue
    const t = (start + end) / 2
    if (insideSlab(ox + dx * t, oz + dz * t, polygon, slab)) intervals.push([start, end])
  }
  return intervals
}

function addTerrainRayCuts(
  cuts: Set<number>,
  origin: number,
  direction: number,
  gridOrigin: number,
  spacing: number,
  count: number,
  start: number,
  end: number,
) {
  if (Math.abs(direction) < 1e-12) return
  const first = (origin + direction * start - gridOrigin) / spacing
  const last = (origin + direction * end - gridOrigin) / spacing
  const low = Math.max(0, Math.ceil(Math.min(first, last)))
  const high = Math.min(count - 1, Math.floor(Math.max(first, last)))
  for (let i = low; i <= high; i++) {
    const t = (gridOrigin + i * spacing - origin) / direction
    if (t > start && t < end) cuts.add(t)
  }
}

/** Where a ray first meets the top of a slab that follows the ground, in the level's frame. */
export function drapedSlabRayHit(
  slab: SlabNode,
  frame: SlabTerrainFrame,
  polygon: [number, number][],
  origin: [number, number, number],
  direction: [number, number, number],
): { t: number; elevation: number } | null {
  const [ox, oy, oz] = origin
  const [dx, dy, dz] = direction
  const [sx, sz] = frame.toSite(ox, oz)
  const [nextX, nextZ] = frame.toSite(ox + dx, oz + dz)
  const siteDx = nextX - sx
  const siteDz = nextZ - sz
  const height = (t: number) =>
    (frame.field ? surfaceHeightAt(frame.field, sx + siteDx * t, sz + siteDz * t) : 0) -
    frame.baseY +
    slab.elevation
  if (Math.hypot(dx, dz) < 1e-12) {
    if (Math.abs(dy) < 1e-12 || !insideSlab(ox, oz, polygon, slab)) return null
    const elevation = height(0)
    const t = (elevation - oy) / dy
    return t > 0 ? { t, elevation } : null
  }
  for (const [start, end] of slabRayIntervals(origin, direction, polygon, slab)) {
    const cuts = new Set([start, end])
    const field = frame.field
    if (field) {
      addTerrainRayCuts(cuts, sx, siteDx, field.origin[0], field.spacing, field.cols, start, end)
      addTerrainRayCuts(cuts, sz, siteDz, field.origin[1], field.spacing, field.rows, start, end)
      addTerrainRayCuts(
        cuts,
        sx + sz,
        siteDx + siteDz,
        field.origin[0] + field.origin[1],
        field.spacing,
        field.cols + field.rows - 1,
        start,
        end,
      )
    }
    const sorted = [...cuts].sort((a, b) => a - b)
    // Between grid lines/diagonals the clamped terrain sample is affine.
    // Solving each segment avoids missing a later hit after a hole or an earlier hit off-slab.
    for (const [i, a] of sorted.entries()) {
      const b = sorted[i + 1]
      if (b === undefined) continue
      const gapA = oy + dy * a - height(a)
      const gapB = oy + dy * b - height(b)
      if (gapA !== 0 && gapB !== 0 && gapA > 0 === gapB > 0) continue
      const t = gapA === 0 ? a : gapB === 0 ? b : a + ((b - a) * gapA) / (gapA - gapB)
      if (t > 0 && insideSlab(ox + dx * t, oz + dz * t, polygon, slab))
        return { t, elevation: height(t) }
    }
  }
  return null
}
