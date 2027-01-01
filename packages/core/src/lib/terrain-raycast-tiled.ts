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
 * How far to march before giving up, in multiples of `spacing`.
 *
 * A ray aimed just above a distant ridge can travel a long way before it dips
 * below the surface, but an unbounded march is a hang risk if a caller passes a
 * near-horizontal ray. The bound is generous relative to any site: at 0.5 m
 * spacing this is 4 km of travel.
 */
const MAX_STEPS = 8192

/**
 * World-XZ bounds of the field, in metres. The march is clipped to this so a ray
 * pointing away from the site terminates immediately instead of stepping
 * MAX_STEPS times through empty space.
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
 * such a ray relies on `MAX_STEPS` to terminate, and an *upward* one burns all
 * 8192 steps before returning null.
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
 * so an XZ-only clip returns an infinite exit and the march has to fall back on
 * `MAX_STEPS`. The Y slab is padded because the surface is bilinear between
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
    if (Math.abs(d) < 1e-12) {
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
  if (!(dirLength >= 1e-12) || !Number.isFinite(dirLength + origin[0] + origin[1] + origin[2]))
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
  const surfaceGap = (t: number) => {
    const p = at(t)
    return p.y - heightAt(field, p.x, p.z)
  }
  const hitAt = (t: number): TerrainHit => {
    const p = at(t)
    return { t, x: p.x, y: field.terrainBreaks?.length ? p.y : heightAt(field, p.x, p.z), z: p.z }
  }

  let prevT = tEnter
  const entryGap = surfaceGap(tEnter)
  // Entering exactly on the surface counts as a hit: a pointer ray grazing the ground must not fall
  // through to the caller's flat-plane fallback.
  if (entryGap === 0) return hitAt(tEnter)
  const startedAbove = entryGap > 0

  const stepT = field.spacing / 2 / dirLength
  const u = sampleCoordinate(origin[0], field.origin[0], field.spacing)
  const v = sampleCoordinate(origin[2], field.origin[1], field.spacing)
  const du = direction[0] / field.spacing
  const dv = direction[2] / field.spacing
  const lines = [latticeLines(u, du, tEnter), latticeLines(v, dv, tEnter)]
  lines.push(latticeLines(u + v, du + dv, tEnter))

  let step = 1
  // Each half cell of travel meets no more than four lines, two of them diagonals. Counted, as far
  // from the origin two successive lines can round to the same t.
  for (let left = 5 * MAX_STEPS; left > 0 && step <= MAX_STEPS; left--) {
    const probe = tEnter + step * stepT
    const t = Math.max(prevT, Math.min(tExit, probe, ...lines.map((line) => line.t)))
    const gap = surfaceGap(t)
    // A crossing in either direction is a surface hit.
    if (gap === 0 || gap > 0 !== startedAbove) {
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
      if (Math.abs(denominator) < 1e-12) continue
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
