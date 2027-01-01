/**
 * Ray → ground of a Terrain v2 site, which has no sample buffer: it is read through its tiles, breaks
 * and ramps, and goes on past them as an analytic continuation (`TerrainField.readHeightAt`).
 *
 * On the tiles the ground is the triangles of the 0.5 m lattice, whose edges are the lines where u, v
 * or u + v is an integer. The ray stops at each of them, as it does over a dense grid: between two
 * the signed gap is linear, and a crest the ray goes in and out of within half a cell is not passed
 * over. Off the lattice (the continuation, the planes beside a break) it also stops every half cell,
 * and the interval the sign changes in is bisected.
 */

import { terrainBreakIsClosed } from './terrain-break-line'
import { terrainBreakHeightAt } from './terrain-break-planes'
import { TERRAIN_CONTINUATION_DISTANCE } from './terrain-continuation'
import { heightAt, heightAtSample, sampleCoordinate, type TerrainField } from './terrain-field'
import { nextLine, snapLine, type TerrainHit, type Vec3 } from './terrain-raycast'

/** Bisection depth. 20 halvings of one cell is sub-micrometre at any sane spacing. */
const REFINE_ITERATIONS = 20

/**
 * The most half cells one ray is followed for: 262 km at 0.5 m spacing. The march is as long as the
 * ray's way through the field's box, which is finite; this only keeps a scene with a stray tile a
 * continent away from hanging the pointer.
 */
const MAX_STEPS = 2 ** 20

/**
 * World-XZ bounds of the field, in metres. The march is clipped to this so a ray
 * pointing away from the site terminates immediately instead of stepping
 * through empty space.
 */
function fieldBounds(field: TerrainField): {
  minX: number
  minZ: number
  maxX: number
  maxZ: number
} {
  const apron = field.readHeightAt ? TERRAIN_CONTINUATION_DISTANCE : 0
  return {
    minX: field.origin[0] - apron,
    minZ: field.origin[1] - apron,
    maxX: field.origin[0] + (field.cols - 1) * field.spacing + apron,
    maxZ: field.origin[1] + (field.rows - 1) * field.spacing + apron,
  }
}

/**
 * Min/max height in metres, cached per field version.
 *
 * The vertical extent is what bounds the march for rays that never leave the
 * field in XZ — a straight-down pointer ray, which is the single most common
 * case, has `dx = dz = 0` and therefore an infinite XZ exit. Without a Y bound
 * such a ray has no end to march to.
 *
 * Sparse fields provide conservative bounds from their authored sources and
 * continuation. Dense fields scan once per immutable field version.
 */
const heightRangeCache = new WeakMap<TerrainField, { minY: number; maxY: number }>()

function heightRange(field: TerrainField): { minY: number; maxY: number } {
  if (field.heightBounds) return { minY: field.heightBounds[0], maxY: field.heightBounds[1] }
  const cached = heightRangeCache.get(field)
  if (cached) return cached
  let min = 0
  let max = min
  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.cols; col++) {
      const h = heightAtSample(field, col, row)
      if (h < min) min = h
      if (h > max) max = h
    }
  }
  const range = { minY: min, maxY: max }
  heightRangeCache.set(field, range)
  return range
}

/**
 * Slab-method clip of the ray against the field's bounding box, returning the
 * `[tEnter, tExit]` interval to march. Null when the ray misses the box.
 *
 * All three axes are clipped, not just XZ. The Y slab is what bounds a
 * straight-down ray — `dx = dz = 0` makes both XZ slabs "parallel and inside",
 * so an XZ-only clip returns an infinite exit. With it, the interval is never longer
 * than the box's diagonal, whatever the length of `direction`. The Y slab is padded because the surface is bilinear between
 * samples and a tangent ray must not be clipped exactly at the extremum.
 */
function clipToField(
  field: TerrainField,
  origin: readonly [number, number, number],
  direction: readonly [number, number, number],
): { tEnter: number; tExit: number } | null {
  const bounds = fieldBounds(field)
  const { minY, maxY } = heightRange(field)
  const pad = field.spacing
  let tEnter = 0
  let tExit = Number.POSITIVE_INFINITY

  const axes: Array<[number, number, number, number]> = [
    [origin[0], direction[0], bounds.minX, bounds.maxX],
    [origin[1], direction[1], minY - pad, maxY + pad],
    [origin[2], direction[2], bounds.minZ, bounds.maxZ],
  ]

  for (const [o, d, lo, hi] of axes) {
    if (d === 0) {
      // Parallel to this slab: either always inside or never.
      if (o < lo || o > hi) return null
      continue
    }
    const t1 = (lo - o) / d
    const t2 = (hi - o) / d
    tEnter = Math.max(tEnter, Math.min(t1, t2))
    tExit = Math.min(tExit, Math.max(t1, t2))
    if (tEnter > tExit) return null
  }

  return { tEnter, tExit }
}

/** The t of each lattice line of one family the ray meets after `tEnter`, in order. */
function latticeLines(start: number, delta: number, tEnter: number) {
  let line = nextLine(snapLine(start + delta * tEnter, start), delta)
  const at = () => (delta === 0 ? Number.POSITIVE_INFINITY : (line - start) / delta)
  let t = at()
  return {
    get t() {
      return t
    },
    get line() {
      return line
    },
    passed(reached: number) {
      if (t > reached) return
      line += delta > 0 ? 1 : -1
      t = at()
    },
  }
}

export function raycastTiledGround(
  field: TerrainField,
  origin: Vec3,
  direction: Vec3,
): TerrainHit | null {
  const dirLength = Math.hypot(direction[0], direction[1], direction[2])
  if (!(dirLength > 0) || !Number.isFinite(dirLength + origin[0] + origin[1] + origin[2]))
    return null
  if (direction[0] === 0 && direction[2] === 0) {
    const y = heightAt(field, origin[0], origin[2])
    const t = (y - origin[1]) / direction[1]
    return t >= 0 ? { t, x: origin[0], y, z: origin[2] } : null
  }

  const clip = clipToField(field, origin, direction)
  if (!clip) return null
  const { tEnter, tExit } = clip

  const at = (t: number) => ({
    x: origin[0] + direction[0] * t,
    y: origin[1] + direction[1] * t,
    z: origin[2] + direction[2] * t,
  })
  // At a graze the gap is zero but for roundoff, which is relative to the heights compared: as over
  // a dense grid, never a fixed distance above the ground.
  const gapOver = (t: number, x: number, z: number) => {
    const y = origin[1] + direction[1] * t
    const ground = heightAt(field, x, z)
    const tolerance = 16 * Number.EPSILON * (Math.abs(origin[1]) + Math.abs(y) + Math.abs(ground))
    return Math.abs(y - ground) <= tolerance ? 0 : y - ground
  }
  const surfaceGap = (t: number) => {
    const p = at(t)
    return gapOver(t, p.x, p.z)
  }
  const hitAt = (t: number): TerrainHit => {
    const p = at(t)
    return { t, x: p.x, y: field.terrainBreaks?.length ? p.y : heightAt(field, p.x, p.z), z: p.z }
  }

  const u = sampleCoordinate(origin[0], field.origin[0], field.spacing)
  const v = sampleCoordinate(origin[2], field.origin[1], field.spacing)
  const du = direction[0] / field.spacing
  const dv = direction[2] / field.spacing
  const linesU = latticeLines(u, du, tEnter)
  const linesV = latticeLines(v, dv, tEnter)
  const linesW = latticeLines(u + v, du + dv, tEnter)
  const lines = [linesU, linesV, linesW]
  // On a line its integer is known. Read the ground exactly there: a coordinate rebuilt from t can
  // round off a crest the ray only touches.
  const gapAtStop = (t: number) => {
    const col = t === linesU.t ? linesU.line : snapLine(u + du * t, u)
    const row =
      t === linesV.t ? linesV.line : t === linesW.t ? linesW.line - col : snapLine(v + dv * t, v)
    return gapOver(t, field.origin[0] + col * field.spacing, field.origin[1] + row * field.spacing)
  }

  let prevT = tEnter
  const entryGap = gapAtStop(tEnter)
  // Entering exactly on the surface counts as a hit: a pointer ray grazing the ground must not fall
  // through to the caller's flat-plane fallback.
  if (entryGap === 0) return hitAt(tEnter)
  const startedAbove = entryGap > 0

  const stepT = field.spacing / 2 / dirLength
  const steps = Math.min(MAX_STEPS, Math.ceil((tExit - tEnter) / stepT) + 1)
  let step = 1
  // Each half cell of travel meets no more than four lines, two of them diagonals. Counted, as far
  // from the origin two successive lines can round to the same t.
  for (let left = 5 * steps; left > 0 && step <= steps; left--) {
    const probe = tEnter + step * stepT
    const t = Math.max(prevT, Math.min(tExit, probe, ...lines.map((line) => line.t)))
    const gap = gapAtStop(t)
    if (gap === 0) return hitAt(t)
    // A crossing in either direction is a surface hit.
    if (gap > 0 !== startedAbove) {
      let lo = prevT
      let hi = t
      for (let i = 0; i < REFINE_ITERATIONS; i++) {
        const mid = (lo + hi) / 2
        if (surfaceGap(mid) > 0 === startedAbove) lo = mid
        else hi = mid
      }
      return hitAt(hi)
    }
    if (t >= tExit) return null
    prevT = t
    if (t >= probe) step++
    for (const line of lines) line.passed(t)
  }
  return null
}

export function raycastBreakFaces(
  field: TerrainField,
  origin: readonly [number, number, number],
  direction: readonly [number, number, number],
): TerrainHit | null {
  const clip = clipToField(field, origin, direction)
  if (!clip) return null
  const reach = Math.hypot(direction[0], direction[2])
  let nearest: TerrainHit | null = null
  for (const terrainBreak of field.terrainBreaks ?? []) {
    const closed = terrainBreakIsClosed(terrainBreak)
    for (let index = 1; index < terrainBreak.line.length; index++) {
      const from = terrainBreak.line[index - 1]
      const to = terrainBreak.line[index]
      if (!from || !to) continue
      const edgeX = to[0] - from[0]
      const edgeZ = to[1] - from[1]
      const denominator = direction[0] * edgeZ - direction[2] * edgeX
      // Parallel to the face, whatever the length of the direction.
      if (Math.abs(denominator) <= 1e-12 * reach) continue
      const offsetX = from[0] - origin[0]
      const offsetZ = from[1] - origin[2]
      const t = (offsetX * edgeZ - offsetZ * edgeX) / denominator
      const u = (offsetX * direction[2] - offsetZ * direction[0]) / denominator
      if (t < clip.tEnter || t > clip.tExit || (nearest && t >= nearest.t)) continue
      if (closed) {
        if (u < 0 || u > 1) continue
      } else if (terrainBreak.line.length > 2) {
        const isFirst = index === 1
        const isLast = index === terrainBreak.line.length - 1
        if ((!isFirst && u < 0) || (!isLast && u > 1)) continue
      }
      const x = origin[0] + direction[0] * t
      const y = origin[1] + direction[1] * t
      const z = origin[2] + direction[2] * t
      const leftM = terrainBreakHeightAt(field, terrainBreak, 'left', x, z)
      const rightM = terrainBreakHeightAt(field, terrainBreak, 'right', x, z)
      if (y >= Math.min(leftM, rightM) && y <= Math.max(leftM, rightM)) nearest = { t, x, y, z }
    }
  }
  return nearest
}
