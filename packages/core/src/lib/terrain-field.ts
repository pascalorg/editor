import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { type TerrainBreakSide, terrainBreakIsClosed } from './terrain-break-line'
import { terrainBreakHeightAt } from './terrain-break-planes'

/**
 * Terrain read primitives for authored quantized grids and sparse virtual ground.
 *
 * Two invariants carry the whole design:
 *
 * 1. **Authored heights are `Int16` multiples of `step`.** Heights are integers, so
 *    "is this ground flat?" is exact integer equality rather than an epsilon
 *    comparison. That is what lets the support election treat terrain as one
 *    discrete candidate (see `slab-support.ts`) instead of a float soup that
 *    never ties. `step` is metres per unit; at 0.01 the Int16 range covers
 *    ±327 m of relief, far past any building site.
 * 2. **Every read goes through `heightAt`.** Consumers never index `heights`
 *    directly. One authority means the mesh, the raycast, the placement
 *    predicate, and the tests cannot disagree about where the ground is.
 *
 * Pure data — no Three.js, per the core layer rule. The mesh built from this
 * lives in `@pascal-app/nodes`.
 */

/**
 * A regular grid of heights over the XZ plane.
 *
 * `origin` is the world XZ of sample [0,0]; sample [c,r] sits at
 * `(origin[0] + c * spacing, origin[1] + r * spacing)`. Row-major, so index
 * `r * cols + c`.
 *
 * Sized `2ⁿ+1` per side by convention (33, 65, 129, …) so a future LOD halving
 * lands on existing samples and shares edge vertices with its neighbour rather
 * than interpolating a seam.
 */
export type TerrainField = {
  /** World XZ of sample [0,0]. */
  readonly origin: readonly [number, number]
  /** Metres between adjacent samples. */
  readonly spacing: number
  readonly cols: number
  readonly rows: number
  /** Metres per `heights` unit — the quantization ladder. */
  readonly step: number
  /** Dense row-major samples; sparse virtual fields may leave this buffer empty. */
  readonly heights: Int16Array
  /** Virtual authority; its box may span sparse terrain without a dense buffer. */
  readonly readHeightAt?: (x: number, z: number) => number
  readonly terrainBreaks?: readonly TerrainBreakNode[]
  readonly readHeightOnSide?: (
    boundary: TerrainBreakNode,
    side: TerrainBreakSide,
    x: number,
    z: number,
  ) => number
  readonly readHeightInRegion?: (originX: number, originZ: number, x: number, z: number) => number
  /**
   * The stored samples as written, where `readHeightAt` reads the ground beside a graded ramp as
   * it was before the grading. A tile write seeds from this, so a write that touches a tile
   * never puts the natural ground back under a corridor's edge samples.
   */
  readonly readStoredHeightAt?: (x: number, z: number) => number
  /** Conservative vertical bounds, including the virtual continuation. */
  readonly heightBounds?: readonly [number, number]
  /** Horizontal far-context plane inferred from the frozen legacy base. */
  readonly contextHeight?: number
}

/** Whether a field is the ground of a Terrain v2 site, read through its tiles, breaks and ramps. */
export function isTiledGround(field: TerrainField): boolean {
  return field.readHeightAt !== undefined
}

/** A rectangular sub-block of samples — the unit of every terrain write. */
export type HeightPatch = {
  readonly col0: number
  readonly row0: number
  readonly cols: number
  readonly rows: number
  /** Row-major quantized heights, length `cols * rows`. */
  readonly heights: Int16Array
}

export const DEFAULT_TERRAIN_STEP = 0.01
export const DEFAULT_TERRAIN_SPACING = 0.5

export function createTerrainField(options?: {
  origin?: readonly [number, number]
  spacing?: number
  cols?: number
  rows?: number
  step?: number
}): TerrainField {
  const cols = options?.cols ?? 65
  const rows = options?.rows ?? 65
  return {
    origin: options?.origin ?? [0, 0],
    spacing: options?.spacing ?? DEFAULT_TERRAIN_SPACING,
    cols,
    rows,
    step: options?.step ?? DEFAULT_TERRAIN_STEP,
    heights: new Int16Array(cols * rows),
  }
}

/** Quantize a metre height onto the field's ladder, clamped to Int16. */
export function quantize(field: TerrainField, metres: number): number {
  if (!Number.isFinite(metres)) return 0
  const raw = Math.round(metres / field.step)
  return Math.max(-32768, Math.min(32767, raw))
}

/** Sample [c,r] in metres. Dense grids clamp at their border; virtual grids
 * delegate even out-of-box samples to the continuous authority. */
export function heightAtSample(field: TerrainField, col: number, row: number): number {
  if (field.readHeightAt) {
    return field.readHeightAt(
      field.origin[0] + Math.trunc(col) * field.spacing,
      field.origin[1] + Math.trunc(row) * field.spacing,
    )
  }
  const c = Math.max(0, Math.min(field.cols - 1, Math.trunc(col)))
  const r = Math.max(0, Math.min(field.rows - 1, Math.trunc(row)))
  return (field.heights[r * field.cols + c] ?? 0) * field.step
}

/** Invert the mesh vertex calculation. A decimal spacing can round the
 * quotient to either side of a grid line, especially far from the origin.
 * Only snap if that exact vertex would produce this world coordinate. */
export function sampleCoordinate(position: number, origin: number, spacing: number) {
  const value = (position - origin) / spacing
  const line = Math.round(value)
  return origin + line * spacing === position ? line : value
}

/**
 * The ground height in metres at a world XZ.
 *
 * This is the single read authority named in the plan. Each cell uses the same
 * `(c+1,r)`–`(c,r+1)` diagonal as authored terrain meshes. A virtual field can
 * also provide analytic continuation, which presentation meshes approximate
 * by sampling this same authority.
 */
export function heightAt(field: TerrainField, x: number, z: number): number {
  if (field.readHeightAt) return field.readHeightAt(x, z)
  if (field.cols < 2 || field.rows < 2) return heightAtSample(field, 0, 0)

  return heightAtGrid(
    field,
    sampleCoordinate(x, field.origin[0], field.spacing),
    sampleCoordinate(z, field.origin[1], field.spacing),
  )
}

/** Interpolation in fractional sample coordinates. Keep rays in this local frame. */
export function heightAtGrid(field: TerrainField, gridX: number, gridZ: number) {
  const u = Math.min(field.cols - 1, Math.max(0, gridX))
  const v = Math.min(field.rows - 1, Math.max(0, gridZ))
  const col = Math.min(field.cols - 2, Math.floor(u))
  const row = Math.min(field.rows - 2, Math.floor(v))
  const tc = u - col
  const tr = v - row

  const { heights, cols, step } = field
  const i = row * cols + col
  // Interpolate in sample units before scaling. At a zero-height crest,
  // scaling the endpoints separately can round the edge below the ray.
  const h10 = heights[i + 1] ?? 0
  const h01 = heights[i + cols] ?? 0
  if (tc + tr === 1) return (h10 * tc + h01 * tr) * step
  if (tc + tr < 1) {
    const h00 = heights[i] ?? 0
    return (h00 + (h10 - h00) * tc + (h01 - h00) * tr) * step
  }
  const h11 = heights[i + cols + 1] ?? 0
  return (h11 + (h01 - h11) * (1 - tc) + (h10 - h11) * (1 - tr)) * step
}

/** The ground a tile write starts from: the stored samples, not the ground beside a cut. */
export function storedHeightAt(field: TerrainField, x: number, z: number): number {
  return field.readStoredHeightAt ? field.readStoredHeightAt(x, z) : heightAt(field, x, z)
}

/**
 * Compatibility name for callers that explicitly describe a rendered surface.
 * There is intentionally no second read model: this delegates to the authored
 * triangle surface or virtual continuation supplied by `heightAt`.
 */
export function surfaceHeightAt(field: TerrainField, x: number, z: number): number {
  return heightAt(field, x, z)
}

/**
 * Surface normal at a world XZ, from analytic central differences.
 *
 * Central differences rather than per-triangle face normals: the field is the
 * authority, so the normal is a property of the *field* and stays continuous
 * across triangle boundaries. Returns a unit vector, +Y up.
 */
function gradientAt(field: TerrainField, x: number, z: number): [number, number] {
  const d = field.spacing
  const regionalRead = field.readHeightInRegion
  const read = regionalRead
    ? (px: number, pz: number) => regionalRead(x, z, px, pz)
    : (px: number, pz: number) => heightAt(field, px, pz)
  const dhdx = (read(x + d, z) - read(x - d, z)) / (2 * d)
  const dhdz = (read(x, z + d) - read(x, z - d)) / (2 * d)
  return [dhdx, dhdz]
}

export function normalAt(field: TerrainField, x: number, z: number): [number, number, number] {
  const [dhdx, dhdz] = gradientAt(field, x, z)
  // Gradient (dh/dx, dh/dz) → normal (-dh/dx, 1, -dh/dz), normalized.
  const len = Math.hypot(dhdx, 1, dhdz)
  return [-dhdx / len, 1 / len, -dhdz / len]
}

/** Slope in radians from horizontal at a world XZ. 0 = flat, π/2 = vertical. */
export function slopeAt(field: TerrainField, x: number, z: number): number {
  const [dhdx, dhdz] = gradientAt(field, x, z)
  return Math.atan(Math.hypot(dhdx, dhdz))
}

type TerrainRect = { minX: number; minZ: number; maxX: number; maxZ: number }
type TerrainPoint = [number, number]

function clipBreakToRect(
  from: TerrainPoint,
  to: TerrainPoint,
  rect: TerrainRect,
  infinite: boolean,
): [TerrainPoint, TerrainPoint] | null {
  let lo = infinite ? Number.NEGATIVE_INFINITY : 0
  let hi = infinite ? Number.POSITIVE_INFINITY : 1
  const dx = to[0] - from[0]
  const dz = to[1] - from[1]
  const axes: [number, number, number, number][] = [
    [from[0], dx, rect.minX, rect.maxX],
    [from[1], dz, rect.minZ, rect.maxZ],
  ]
  for (const [start, delta, min, max] of axes) {
    if (delta === 0) {
      if (start <= min || start >= max) return null
      continue
    }
    const a = (min - start) / delta
    const b = (max - start) / delta
    lo = Math.max(lo, Math.min(a, b))
    hi = Math.min(hi, Math.max(a, b))
    if (lo >= hi) return null
  }
  return [
    [from[0] + lo * dx, from[1] + lo * dz],
    [from[0] + hi * dx, from[1] + hi * dz],
  ]
}

function breakTracesAreLevel(
  field: TerrainField,
  boundary: TerrainBreakNode,
  rect: TerrainRect,
  level: number,
): boolean {
  const infinite = !terrainBreakIsClosed(boundary)
  for (let i = 1; i < boundary.line.length; i++) {
    const from = boundary.line[i - 1]
    const to = boundary.line[i]
    if (!from || !to || (infinite && i > 1)) continue
    const span = clipBreakToRect(from, to, rect, infinite)
    if (!span) continue
    const [a, b] = span
    const count = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / field.spacing))
    for (let j = 0; j <= count; j++) {
      const x = a[0] + (b[0] - a[0]) * (j / count)
      const z = a[1] + (b[1] - a[1]) * (j / count)
      if (
        terrainBreakHeightAt(field, boundary, 'left', x, z) !== level ||
        terrainBreakHeightAt(field, boundary, 'right', x, z) !== level
      )
        return false
    }
  }
  return true
}

function isFlatWithBreaks(field: TerrainField, rect: TerrainRect): boolean {
  const { minX, minZ, maxX, maxZ } = rect
  if (maxX < minX || maxZ < minZ) return true
  const level = heightAt(field, minX, minZ)
  if (
    ![
      [maxX, minZ],
      [minX, maxZ],
      [maxX, maxZ],
    ].every(([x, z]) => x !== undefined && z !== undefined && heightAt(field, x, z) === level)
  )
    return false
  if (!field.terrainBreaks?.every((boundary) => breakTracesAreLevel(field, boundary, rect, level)))
    return false
  const c0 = Math.ceil((minX - field.origin[0]) / field.spacing)
  const r0 = Math.ceil((minZ - field.origin[1]) / field.spacing)
  const c1 = Math.floor((maxX - field.origin[0]) / field.spacing)
  const r1 = Math.floor((maxZ - field.origin[1]) / field.spacing)
  for (let r = r0; r <= r1; r++)
    for (let c = c0; c <= c1; c++) if (heightAtSample(field, c, r) !== level) return false
  return true
}

/**
 * True when every authority sample under the world-XZ rect has the identical
 * height — the placement predicate for kinds that need level ground.
 *
 * Authored grids compare heights on their quantization ladder. Analytic
 * continuation uses the same exact equality, so a constant context plane is
 * flat while any measured variation remains visible to the predicate.
 */
export function isFlatOver(
  field: TerrainField,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
): boolean {
  if (field.terrainBreaks?.length) return isFlatWithBreaks(field, { minX, minZ, maxX, maxZ })
  const c0 = field.readHeightAt
    ? Math.floor((minX - field.origin[0]) / field.spacing)
    : Math.max(0, Math.floor((minX - field.origin[0]) / field.spacing))
  const r0 = field.readHeightAt
    ? Math.floor((minZ - field.origin[1]) / field.spacing)
    : Math.max(0, Math.floor((minZ - field.origin[1]) / field.spacing))
  const c1 = field.readHeightAt
    ? Math.ceil((maxX - field.origin[0]) / field.spacing)
    : Math.min(field.cols - 1, Math.ceil((maxX - field.origin[0]) / field.spacing))
  const r1 = field.readHeightAt
    ? Math.ceil((maxZ - field.origin[1]) / field.spacing)
    : Math.min(field.rows - 1, Math.ceil((maxZ - field.origin[1]) / field.spacing))
  if (c1 < c0 || r1 < r0) return true

  const first = heightAtSample(field, c0, r0)
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (heightAtSample(field, c, r) !== first) return false
    }
  }
  return true
}

/**
 * The one write API. Every terrain mutation — brush stroke, DEM import, scan
 * conversion, preset, MCP tool — lands here.
 *
 * Returns a new field with a new `heights` buffer, so a stroke's before/after
 * pair can be diffed for undo and for `diffToPatches`. Patch samples outside
 * the field are ignored rather than throwing: an imported DEM is allowed to
 * overhang the site, and clipping is the sane response.
 */
export function applyHeightPatch(field: TerrainField, patch: HeightPatch): TerrainField {
  if (field.readHeightAt) throw new Error('Materialize a bounded terrain edit field before writing')
  const heights = new Int16Array(field.heights)
  for (let pr = 0; pr < patch.rows; pr++) {
    const row = patch.row0 + pr
    if (row < 0 || row >= field.rows) continue
    const destBase = row * field.cols
    const srcBase = pr * patch.cols
    for (let pc = 0; pc < patch.cols; pc++) {
      const col = patch.col0 + pc
      if (col < 0 || col >= field.cols) continue
      heights[destBase + col] = patch.heights[srcBase + pc] ?? 0
    }
  }
  return { ...field, heights }
}

/** The world-XZ sample range a rect covers, clamped to the field. Shared by
 * the brushes so every tool agrees which samples a footprint touches. */
export function sampleRangeOver(
  field: TerrainField,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
): { col0: number; row0: number; col1: number; row1: number } | null {
  const col0 = Math.max(0, Math.floor((minX - field.origin[0]) / field.spacing))
  const row0 = Math.max(0, Math.floor((minZ - field.origin[1]) / field.spacing))
  const col1 = Math.min(field.cols - 1, Math.ceil((maxX - field.origin[0]) / field.spacing))
  const row1 = Math.min(field.rows - 1, Math.ceil((maxZ - field.origin[1]) / field.spacing))
  if (col1 < col0 || row1 < row0) return null
  return { col0, row0, col1, row1 }
}

/**
 * The only brush in the first slice: set every sample under a world-XZ rect to
 * one absolute height.
 *
 * Absolute-height flatten before raise/lower is deliberate. A raise/lower brush
 * answers "make this taller", which the user cannot aim; flatten-to-height
 * answers "put the ground at 2.5 m here", which is the actual task when siting
 * a building — and it is the one brush whose result is predictable enough to
 * test. Returns null when the rect misses the field entirely.
 */
export function flattenPatch(
  field: TerrainField,
  rect: { minX: number; minZ: number; maxX: number; maxZ: number },
  metres: number,
): HeightPatch | null {
  const range = sampleRangeOver(field, rect.minX, rect.minZ, rect.maxX, rect.maxZ)
  if (!range) return null
  const cols = range.col1 - range.col0 + 1
  const rows = range.row1 - range.row0 + 1
  const value = quantize(field, metres)
  const heights = new Int16Array(cols * rows)
  heights.fill(value)
  return { col0: range.col0, row0: range.row0, cols, rows, heights }
}

/**
 * Split the difference between two fields into patches that each stay under
 * `maxBytes` when serialized.
 *
 * This exists because scene operations are capped at
 * `MAX_SCENE_OPERATION_BYTES` (64 KiB) and each mutation carries both `from`
 * and `to` — so a whole-field write is over budget the moment the grid gets
 * interesting. Rows are the split unit: a patch is always whole rows, which
 * keeps reassembly trivial and means a single-row edit costs one row.
 *
 * Returns the minimal dirty row span, so a small brush stroke on a large field
 * produces a small patch rather than a full-field rewrite.
 */
export function diffToPatches(
  before: TerrainField,
  after: TerrainField,
  maxBytes: number,
): HeightPatch[] {
  if (before.cols !== after.cols || before.rows !== after.rows) {
    // Shape changed — the whole field is dirty; chunk it wholesale.
    return chunkRows(after, 0, after.rows - 1, maxBytes)
  }

  const patches: HeightPatch[] = []
  let runStart = -1
  for (let r = 0; r < after.rows; r++) {
    const base = r * after.cols
    let dirty = false
    for (let c = 0; c < after.cols; c++) {
      if (before.heights[base + c] !== after.heights[base + c]) {
        dirty = true
        break
      }
    }
    if (dirty && runStart < 0) runStart = r
    if (!dirty && runStart >= 0) {
      patches.push(...chunkRows(after, runStart, r - 1, maxBytes))
      runStart = -1
    }
  }
  if (runStart >= 0) patches.push(...chunkRows(after, runStart, after.rows - 1, maxBytes))
  return patches
}

/** Slice a whole-row span into patches that each fit `maxBytes`. */
function chunkRows(
  field: TerrainField,
  firstRow: number,
  lastRow: number,
  maxBytes: number,
): HeightPatch[] {
  // 2 bytes per Int16 sample, and the transport carries `from` + `to`, so a
  // row costs twice its raw size. Halving the budget up front keeps the caller
  // from having to know that.
  const bytesPerRow = field.cols * 2 * 2
  const rowsPerChunk = Math.max(1, Math.floor(maxBytes / Math.max(1, bytesPerRow)))
  const patches: HeightPatch[] = []
  for (let start = firstRow; start <= lastRow; start += rowsPerChunk) {
    const end = Math.min(lastRow, start + rowsPerChunk - 1)
    const rows = end - start + 1
    patches.push({
      col0: 0,
      row0: start,
      cols: field.cols,
      rows,
      heights: field.heights.slice(start * field.cols, (end + 1) * field.cols),
    })
  }
  return patches
}
