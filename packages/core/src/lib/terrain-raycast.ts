import {
  heightAt,
  heightAtGrid,
  isTiledGround,
  sampleCoordinate,
  type TerrainField,
} from './terrain-field'
import { raycastBreakFaces, raycastTiledGround } from './terrain-raycast-tiled'

export type TerrainHit = {
  /** Parameter along the (unnormalized) direction vector. */
  readonly t: number
  readonly x: number
  readonly y: number
  readonly z: number
}

// Patches replace the buffer. Cache sample units so rescaling step stays valid.
const ranges = new WeakMap<Int16Array, { min: number; max: number }>()
function heightRange(heights: Int16Array) {
  const cached = ranges.get(heights)
  if (cached) return cached
  let min = Infinity
  let max = -Infinity
  for (let i = 0; i < heights.length; i++) {
    const h = heights[i] ?? 0
    if (h < min) min = h
    if (h > max) max = h
  }
  const range = { min, max }
  ranges.set(heights, range)
  return range
}

export type Vec3 = readonly [number, number, number]

function hitAt(field: TerrainField, origin: Vec3, direction: Vec3, t: number): TerrainHit {
  const x = origin[0] + direction[0] * t
  const z = origin[2] + direction[2] * t
  return { t, x, y: heightAt(field, x, z), z }
}

// Two coincident grid crossings can differ by a few ulps after division
// by spacing. Snap in sample coordinates, independent of ray speed.
export function snapLine(value: number, start: number) {
  const line = Math.round(value)
  return Math.abs(value - line) <= 8 * Number.EPSILON * (1 + Math.abs(start) + Math.abs(value))
    ? line
    : value
}

export function nextLine(p: number, d: number) {
  return d > 0 ? Math.floor(p) + 1 : Math.ceil(p) - 1
}

/**
 * First contact from either side, in Ray.at(t) units. A coplanar ray hits
 * at entry. In grid coordinates the mesh edges are exactly the lines where
 * u, v or u + v is an integer. Merge the three sequences of crossings in
 * ray order. Between crossings the signed gap is linear, so even two roots
 * in the same cell are separated and the nearer one wins.
 */
function raycastDenseGround(field: TerrainField, origin: Vec3, direction: Vec3): TerrainHit | null {
  const x = origin[0]
  const y = origin[1]
  const z = origin[2]
  const dx = direction[0]
  const dy = direction[1]
  const dz = direction[2]
  const { cols, rows, spacing, step, heights } = field
  if (cols < 2 || rows < 2 || !(spacing > 0) || !(step > 0) || heights.length !== cols * rows)
    return null
  if (!Number.isFinite(x + y + z) || !Number.isFinite(dx + dy + dz)) return null
  const x0 = field.origin[0]
  const z0 = field.origin[1]
  const maxX = x0 + (cols - 1) * spacing
  const maxZ = z0 + (rows - 1) * spacing
  // The most common case needs one height query and no scan of the field.
  if (dx === 0 && dz === 0) {
    if (dy === 0 || x < x0 || x > maxX || z < z0 || z > maxZ) return null
    const h = heightAt(field, x, z)
    const t = (h - y) / dy
    return t >= 0 && Number.isFinite(t) ? { x, y: h, z, t: Math.max(0, t) } : null
  }

  let tEnter = 0
  let tExit = Infinity
  function clip(p: number, d: number, lo: number, hi: number) {
    if (d === 0) return p >= lo && p <= hi
    const a = (lo - p) / d
    const b = (hi - p) / d
    tEnter = Math.max(tEnter, Math.min(a, b))
    tExit = Math.min(tExit, Math.max(a, b))
    return tEnter <= tExit
  }
  if (!clip(x, dx, x0, maxX) || !clip(z, dz, z0, maxZ)) return null
  // Skip empty air. One height step of padding keeps grazes inside the slab.
  const { min, max } = heightRange(heights)
  if (!clip(y, dy, (min - 1) * step, (max + 1) * step) || !Number.isFinite(tExit)) return null

  // Work in sample coordinates to avoid adding a large site offset at each edge.
  const ou = sampleCoordinate(x, x0, spacing)
  const ov = sampleCoordinate(z, z0, spacing)
  const ow = ou + ov
  const du = dx / spacing
  const dv = dz / spacing
  const dw = du + dv

  // At a graze both gaps can have the same sign. Allow roundoff relative
  // to the heights being compared, never a fixed distance above the ground.
  const gapAt = (t: number, u: number, v: number) => {
    const ground = heightAtGrid(field, u, v)
    const ray = y + dy * t
    const gap = ray - ground
    const tolerance = 16 * Number.EPSILON * (Math.abs(y) + Math.abs(ray) + Math.abs(ground))
    return Math.abs(gap) <= tolerance ? 0 : gap
  }
  let prevT = tEnter
  const entryU = snapLine(ou + du * tEnter, ou)
  const entryV = snapLine(ov + dv * tEnter, ov)
  let prevGap = gapAt(prevT, entryU, entryV)
  if (prevGap === 0) return hitAt(field, origin, direction, tEnter)
  const startedAbove = prevGap > 0

  // Next line of each family, and the t at which the ray reaches it. Each t is
  // derived from its integer line, so error does not accumulate along the ray.
  let ku = nextLine(entryU, du)
  let kv = nextLine(entryV, dv)
  let kw = nextLine(entryU + entryV, dw)
  let tu = du === 0 ? Infinity : (ku - ou) / du
  let tv = dv === 0 ? Infinity : (kv - ov) / dv
  let tw = dw === 0 ? Infinity : (kw - ow) / dw

  // There are fewer than 2 * (cols + rows) grid lines, including diagonals.
  // This also bounds work if two successive lines round to the same t.
  for (let left = 2 * (cols + rows); left >= 0; left--) {
    const t = Math.min(tu, tv, tw, tExit)
    // Use the known integer coordinate at an edge, including a zero-height
    // crest. Reconstructing both coordinates from t can round off the crest.
    const u = t === tu ? ku : snapLine(ou + du * t, ou)
    const v = t === tv ? kv : t === tw ? kw - u : snapLine(ov + dv * t, ov)
    const gap = gapAt(t, u, v)
    if (gap === 0) return hitAt(field, origin, direction, t)
    if (gap > 0 !== startedAbove) {
      const root = prevT + (t - prevT) * (prevGap / (prevGap - gap))
      return hitAt(field, origin, direction, root)
    }
    if (t === tExit) return null
    // A vertex can advance all three sequences together.
    if (t === tu) {
      ku += du > 0 ? 1 : -1
      tu = (ku - ou) / du
    }
    if (t === tv) {
      kv += dv > 0 ? 1 : -1
      tv = (kv - ov) / dv
    }
    if (t === tw) {
      kw += dw > 0 ? 1 : -1
      tw = (kw - ow) / dw
    }
    prevT = t
    prevGap = gap
  }
  return null
}

/**
 * First contact of a ray with the ground from either side, or with the vertical face of a break in
 * it, in Ray.at(t) units: a viewer can pass a three.js ray through unchanged.
 */
export function raycastTerrain(
  field: TerrainField,
  origin: Vec3,
  direction: Vec3,
): TerrainHit | null {
  const ground = isTiledGround(field)
    ? raycastTiledGround(field, origin, direction)
    : raycastDenseGround(field, origin, direction)
  if (!field.terrainBreaks?.length) return ground
  const face = raycastBreakFaces(field, origin, direction)
  // A face within a micrometre of the ground wins. `t` is in units of the direction's length.
  const micrometre = 1e-6 / Math.hypot(direction[0], direction[1], direction[2])
  return face && (!ground || face.t <= ground.t + micrometre) ? face : ground
}
