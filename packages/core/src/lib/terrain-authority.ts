import { refuse } from '../agent-tools/refusal'
import { isImmutableNodeRecord } from '../runtime/node-queries'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { TERRAIN_TILE_SIZE } from '../schema/nodes/terrain-tile'
import { terrainBreaksOf } from './terrain-break-query'
import {
  boxCrossesTerrainBreak,
  cellBreakClipPoints,
  clipSegmentToBox,
  evaluateNumericBreakSide,
  hasIsolatedTerrainPlaneFlagged,
  isolatedCellPlaneRange,
  isolatedTriangleFlags,
  readIsolatedTerrainPlaneFlagged,
  type TerrainBreakSide,
  terrainBreakIsClosed,
  terrainBreakIsStraightOpen,
  terrainBreakSideAt,
} from './terrain-breaks'
import {
  DEFAULT_TERRAIN_SPACING,
  DEFAULT_TERRAIN_STEP,
  heightAt,
  heightAtSample,
  type TerrainField,
} from './terrain-field'
import {
  type GradedSample,
  gradedSamplesOf,
  insideRampCut,
  type RampCut,
  rampCutOf,
  rampsGradingOf,
} from './terrain-ramp-cut'
import { type TerrainNodes, type TerrainSite, terrainTilesOf, tileFieldOf } from './terrain-tiles'

/** Border value and outward slope decay to the source-derived context plane at 64m. */
export const TERRAIN_CONTINUATION_DISTANCE = 64
const CONTINUATION_TILE_RADIUS = Math.ceil(TERRAIN_CONTINUATION_DISTANCE / TERRAIN_TILE_SIZE)
/** Flat sites and tile-only sites have no legacy relief from which to infer context. */
export const TERRAIN_CONTEXT_HEIGHT = 0

/** Frozen legacy minimum, capped at datum; tile edits and lot resizing never move it. */
export function terrainContextHeightOf(base: TerrainField | null): number {
  if (base?.contextHeight !== undefined) return base.contextHeight
  let minimum = TERRAIN_CONTEXT_HEIGHT
  if (base) for (const sample of base.heights) minimum = Math.min(minimum, sample * base.step)
  return minimum
}

type TileField = { ix: number; iz: number; field: TerrainField }
type Border = { x: number; z: number; distance: number }

const TILE_GRID_OFFSET = 0x100000
const TILE_GRID_SPAN = 0x200000
const tileGrids = new WeakMap<Map<string, TileField>, Map<number, TileField>>()

function tileGridOf(tiles: Map<string, TileField>): Map<number, TileField> {
  let grid = tileGrids.get(tiles)
  if (!grid) {
    grid = new Map()
    for (const tile of tiles.values()) {
      if (Math.abs(tile.ix) < TILE_GRID_OFFSET && Math.abs(tile.iz) < TILE_GRID_OFFSET) {
        grid.set((tile.ix + TILE_GRID_OFFSET) * TILE_GRID_SPAN + tile.iz + TILE_GRID_OFFSET, tile)
      }
    }
    tileGrids.set(tiles, grid)
  }
  return grid
}

function tileInGrid(
  tiles: Map<string, TileField>,
  grid: Map<number, TileField>,
  ix: number,
  iz: number,
): TileField | undefined {
  if (Math.abs(ix) < TILE_GRID_OFFSET && Math.abs(iz) < TILE_GRID_OFFSET) {
    return grid.get((ix + TILE_GRID_OFFSET) * TILE_GRID_SPAN + iz + TILE_GRID_OFFSET)
  }
  return tiles.get(`${ix},${iz}`)
}

function borderOf(field: TerrainField, x: number, z: number): Border {
  const bx = Math.max(
    field.origin[0],
    Math.min(x, field.origin[0] + (field.cols - 1) * field.spacing),
  )
  const bz = Math.max(
    field.origin[1],
    Math.min(z, field.origin[1] + (field.rows - 1) * field.spacing),
  )
  return { x: bx, z: bz, distance: Math.hypot(x - bx, z - bz) }
}

function tileAt(tiles: Map<string, TileField>, x: number, z: number): TileField | undefined {
  if (tiles.size === 0) return undefined
  const grid = tileGridOf(tiles)
  const ix = Math.floor(x / TERRAIN_TILE_SIZE)
  const iz = Math.floor(z / TERRAIN_TILE_SIZE)
  const onX = x === ix * TERRAIN_TILE_SIZE
  const onZ = z === iz * TERRAIN_TILE_SIZE
  if (onX) {
    if (onZ) {
      const corner = tileInGrid(tiles, grid, ix - 1, iz - 1)
      if (corner) return corner
    }
    const left = tileInGrid(tiles, grid, ix - 1, iz)
    if (left) return left
  }
  if (onZ) {
    const top = tileInGrid(tiles, grid, ix, iz - 1)
    if (top) return top
  }
  return tileInGrid(tiles, grid, ix, iz)
}

function tileSample(
  tiles: Map<string, TileField>,
  tile: TileField,
  col: number,
  row: number,
): number {
  const x = tile.field.origin[0] + col * tile.field.spacing
  const z = tile.field.origin[1] + row * tile.field.spacing
  const owner = tileAt(tiles, x, z) ?? tile
  return heightAtSample(
    owner.field,
    (x - owner.field.origin[0]) / owner.field.spacing,
    (z - owner.field.origin[1]) / owner.field.spacing,
  )
}

function tileHeight(tiles: Map<string, TileField>, tile: TileField, x: number, z: number): number {
  const field = tile.field
  const u = Math.max(0, Math.min(field.cols - 1, (x - field.origin[0]) / field.spacing))
  const v = Math.max(0, Math.min(field.rows - 1, (z - field.origin[1]) / field.spacing))
  const col = Math.min(field.cols - 2, Math.floor(u))
  const row = Math.min(field.rows - 2, Math.floor(v))
  const tc = u - col
  const tr = v - row
  const h00 = tileSample(tiles, tile, col, row)
  const h10 = tileSample(tiles, tile, col + 1, row)
  const h01 = tileSample(tiles, tile, col, row + 1)
  const h11 = tileSample(tiles, tile, col + 1, row + 1)
  return tc + tr <= 1
    ? h00 + (h10 - h00) * tc + (h01 - h00) * tr
    : h11 + (h01 - h11) * (1 - tc) + (h10 - h11) * (1 - tr)
}

function continuedHeight(
  field: TerrainField,
  read: (x: number, z: number) => number,
  x: number,
  z: number,
  border: Border,
  contextHeight: number,
): number {
  const dx = x - border.x
  const dz = z - border.z
  const h = read(border.x, border.z)
  const slopeX =
    dx === 0
      ? 0
      : (Math.sign(dx) * (h - read(border.x - Math.sign(dx) * field.spacing, border.z))) /
        field.spacing
  const slopeZ =
    dz === 0
      ? 0
      : (Math.sign(dz) * (h - read(border.x, border.z - Math.sign(dz) * field.spacing))) /
        field.spacing
  const t = border.distance / TERRAIN_CONTINUATION_DISTANCE
  return (
    contextHeight +
    (h - contextHeight) * (1 - 3 * t * t + 2 * t * t * t) +
    (slopeX * dx + slopeZ * dz) * (1 - t) * (1 - t)
  )
}

type ContinuationCandidate = {
  field: TerrainField
  border: Border
  read: (x: number, z: number) => number
}

function nearContinuationFields(
  tiles: Map<string, TileField>,
  base: TerrainField | null,
  x: number,
  z: number,
  accept: (field: TerrainField, border: Border, tile?: TileField) => ContinuationCandidate | null,
): ContinuationCandidate[] {
  const candidates: ContinuationCandidate[] = []
  if (tiles.size > 0) {
    const grid = tileGridOf(tiles)
    const ix0 = Math.floor(x / TERRAIN_TILE_SIZE)
    const iz0 = Math.floor(z / TERRAIN_TILE_SIZE)
    const maxSafeCoord = Number.MAX_SAFE_INTEGER - CONTINUATION_TILE_RADIUS
    if (
      Number.isSafeInteger(ix0) &&
      Number.isSafeInteger(iz0) &&
      Math.abs(ix0) <= maxSafeCoord &&
      Math.abs(iz0) <= maxSafeCoord
    ) {
      // Preserve ascending (ix, iz) iteration order of terrainTilesOf for bit-exact blending.
      for (let dx = -CONTINUATION_TILE_RADIUS; dx <= CONTINUATION_TILE_RADIUS; dx++) {
        const ix = ix0 + dx
        for (let dz = -CONTINUATION_TILE_RADIUS; dz <= CONTINUATION_TILE_RADIUS; dz++) {
          const iz = iz0 + dz
          const tile = tileInGrid(tiles, grid, ix, iz)
          if (!tile) continue
          const border = borderOf(tile.field, x, z)
          if (border.distance >= TERRAIN_CONTINUATION_DISTANCE) continue
          const candidate = accept(tile.field, border, tile)
          if (candidate) candidates.push(candidate)
        }
      }
    } else {
      for (const tile of tiles.values()) {
        const border = borderOf(tile.field, x, z)
        if (border.distance >= TERRAIN_CONTINUATION_DISTANCE) continue
        const candidate = accept(tile.field, border, tile)
        if (candidate) candidates.push(candidate)
      }
    }
  }
  if (base) {
    const border = borderOf(base, x, z)
    if (border.distance < TERRAIN_CONTINUATION_DISTANCE) {
      const candidate = accept(base, border)
      if (candidate) candidates.push(candidate)
    }
  }
  return candidates
}

function continuation(
  candidates: ContinuationCandidate[],
  x: number,
  z: number,
  contextHeight: number,
): number {
  let nearestDistance = TERRAIN_CONTINUATION_DISTANCE
  for (const { border, read } of candidates) {
    if (border.distance === 0) return read(x, z)
    nearestDistance = Math.min(nearestDistance, border.distance)
  }
  let weighted = 0
  let weightSum = 0
  for (const { field, border, read } of candidates) {
    // Inverse-distance blending avoids a bisector seam between disconnected authored tiles.
    const weight =
      ((1 - border.distance / TERRAIN_CONTINUATION_DISTANCE) *
        (nearestDistance / border.distance)) **
      2
    weighted += continuedHeight(field, read, x, z, border, contextHeight) * weight
    weightSum += weight
  }
  return weightSum > 0 ? weighted / weightSum : contextHeight
}

function boundsSources(tiles: Map<string, TileField>, base: TerrainField | null): BoundsSource[] {
  const sources: BoundsSource[] = [...tiles.values()].map((tile) => ({
    field: tile.field,
    exposed: [
      !tiles.has(`${tile.ix - 1},${tile.iz}`),
      !tiles.has(`${tile.ix + 1},${tile.iz}`),
      !tiles.has(`${tile.ix},${tile.iz - 1}`),
      !tiles.has(`${tile.ix},${tile.iz + 1}`),
    ],
    notch: [
      !tiles.has(`${tile.ix - 1},${tile.iz - 1}`),
      !tiles.has(`${tile.ix + 1},${tile.iz - 1}`),
      !tiles.has(`${tile.ix - 1},${tile.iz + 1}`),
      !tiles.has(`${tile.ix + 1},${tile.iz + 1}`),
    ],
  }))
  if (base) sources.push({ field: base, exposed: [true, true, true, true] })
  return sources
}

function unionExtent(site: TerrainSite, fields: TerrainField[]) {
  const points: (readonly [number, number])[] = [...(site.polygon?.points ?? [])]
  for (const field of fields) {
    points.push(field.origin, [
      field.origin[0] + (field.cols - 1) * field.spacing,
      field.origin[1] + (field.rows - 1) * field.spacing,
    ])
  }
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of points) {
    minX = Math.min(minX, x)
    minZ = Math.min(minZ, z)
    maxX = Math.max(maxX, x)
    maxZ = Math.max(maxZ, z)
  }
  minX = Math.floor(minX / DEFAULT_TERRAIN_SPACING)
  minZ = Math.floor(minZ / DEFAULT_TERRAIN_SPACING)
  maxX = Math.ceil(maxX / DEFAULT_TERRAIN_SPACING)
  maxZ = Math.ceil(maxZ / DEFAULT_TERRAIN_SPACING)
  const originX = minX * DEFAULT_TERRAIN_SPACING
  const originZ = minZ * DEFAULT_TERRAIN_SPACING
  return {
    origin: [originX, originZ] as const,
    cols: maxX - minX + 1,
    rows: maxZ - minZ + 1,
    extent: [
      originX,
      originZ,
      maxX * DEFAULT_TERRAIN_SPACING,
      maxZ * DEFAULT_TERRAIN_SPACING,
    ] as const,
  }
}

function authorityHeightBounds(fields: TerrainField[]): readonly [number, number] {
  let lo = TERRAIN_CONTEXT_HEIGHT
  let hi = TERRAIN_CONTEXT_HEIGHT
  let smallestSpacing = Number.POSITIVE_INFINITY
  for (const field of fields) {
    smallestSpacing = Math.min(smallestSpacing, field.spacing)
    for (const sample of field.heights) {
      lo = Math.min(lo, sample * field.step)
      hi = Math.max(hi, sample * field.step)
    }
  }
  // d(1-d/N)² peaks at 4N/27; both outward slope components fit this envelope.
  const slopeRelief =
    (((hi - lo) / smallestSpacing) * Math.SQRT2 * TERRAIN_CONTINUATION_DISTANCE * 4) / 27
  return [lo - slopeRelief, hi + slopeRelief]
}

/** The slope term's range over the quadrant of directions a corner sample continues into. */
function quadrantSlope(gx: number, gz: number): [number, number] {
  const upper = gx >= 0 && gz >= 0 ? Math.hypot(gx, gz) : Math.max(gx, gz)
  const lower = gx <= 0 && gz <= 0 ? -Math.hypot(gx, gz) : Math.min(gx, gz)
  return [lower, upper]
}

const T_STEPS = 64

type BoundsSource = {
  field: TerrainField
  /** Which sides no neighbouring tile covers: west, east, north, south (x-, x+, z-, z+). */
  exposed: readonly [boolean, boolean, boolean, boolean]
  /** Corners (nw, ne, sw, se) with no tile diagonally beyond them, though both sides are shared. */
  notch?: readonly [boolean, boolean, boolean, boolean]
}

/**
 * The tightest bounds the authority's own formulas allow, not a worst case over the slope.
 *
 * Inside a source's rectangle the ground is one of its samples (or a plane through three).
 * Outside, `continuation` blends, with positive weights, each source's continued value, so its
 * range is inside the union of the sources' own: from a border sample of height h, outward slope
 * g and distance t of 64 m, `continuedHeight` is ctx + (h - ctx)(1 - 3t² + 2t³) + g·64·t(1 - t)²,
 * linear in (h, g) for a fixed t and the border's h and g linear between samples, so its extremes
 * are at the lattice samples of the border. Only a side no neighbouring tile covers is a border
 * ground continues from: past a shared side the ground is the neighbour's own samples, and the
 * weights give a tile behind another next to nothing. `slopeRelief` before was the largest slope
 * the quantisation could hold times the full distance: a ±160 m envelope for 6 m of relief.
 */
function tightHeightBounds(sources: BoundsSource[], contextHeight: number): [number, number] {
  let lo = Math.min(TERRAIN_CONTEXT_HEIGHT, contextHeight)
  let hi = TERRAIN_CONTEXT_HEIGHT
  for (const { field, exposed, notch } of sources) {
    for (const sample of field.heights) {
      lo = Math.min(lo, sample * field.step)
      hi = Math.max(hi, sample * field.step)
    }
    const { cols, rows, spacing, step, heights } = field
    if (cols < 2 || rows < 2) continue
    const at = (c: number, r: number) => (heights[r * cols + c] ?? 0) * step
    const reach = (h: number, gLow: number, gHigh: number) => {
      for (let k = 0; k <= T_STEPS; k++) {
        const t = k / T_STEPS
        const blend = contextHeight + (h - contextHeight) * (1 - 3 * t * t + 2 * t * t * t)
        const slope = TERRAIN_CONTINUATION_DISTANCE * t * (1 - t) * (1 - t)
        lo = Math.min(lo, blend + gLow * slope)
        hi = Math.max(hi, blend + gHigh * slope)
      }
    }
    const [west, east, north, south] = exposed
    const [nw, ne, sw, se] = notch ?? [false, false, false, false]
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const corner =
          (nw && c === 0 && r === 0) ||
          (ne && c === cols - 1 && r === 0) ||
          (sw && c === 0 && r === rows - 1) ||
          (se && c === cols - 1 && r === rows - 1)
        const onWest = (west || corner) && c === 0
        const onEast = (east || corner) && c === cols - 1
        const onNorth = (north || corner) && r === 0
        const onSouth = (south || corner) && r === rows - 1
        if (!(onWest || onEast || onNorth || onSouth)) continue
        const h = at(c, r)
        // Outward slopes along x and z, where this sample is on that side's border.
        const gx = onWest
          ? (h - at(1, r)) / spacing
          : onEast
            ? (h - at(cols - 2, r)) / spacing
            : undefined
        const gz = onNorth
          ? (h - at(c, 1)) / spacing
          : onSouth
            ? (h - at(c, rows - 2)) / spacing
            : undefined
        if (gx !== undefined && gz !== undefined) {
          const [low, high] = quadrantSlope(gx, gz)
          reach(h, low, high)
        } else {
          const g = (gx ?? gz) as number
          reach(h, g, g)
        }
      }
  }
  // The tiles behind another contribute a sliver of their own continuation, weights near zero.
  const pad = 0.01 + 0.01 * (hi - lo)
  return [lo - pad, hi + pad]
}

type BreakAuthority = {
  breaks: TerrainBreakNode[]
  lineKey: string
  tiles: Map<string, TileField>
  base: TerrainField | null
  contextByRegion: Map<string, number>
  fallback?: BreakAuthority
}

function breaksLineKey(breaks: readonly TerrainBreakNode[]): string {
  return breaks.map((boundary) => boundary.line.map(([x, z]) => `${x},${z}`).join(';')).join('|')
}
const breakAuthorities = new WeakMap<TerrainField, BreakAuthority>()
/** The two grounds a ramp-cut authority is made of, so a live preview can be made of both. */
const rampCutHalves = new WeakMap<
  TerrainField,
  { graded: TerrainField; natural: TerrainField; cuts: readonly RampCut[] }
>()
/** Authorities whose bounds are the true ones (tiles or breaks), not the legacy envelope. */
const tightBounds = new WeakSet<TerrainField>()

export type VerticalRange = { minY: number; maxY: number }
type VerticalRangeSpec =
  | {
      kind: 'authority'
      base: TerrainField | null
      tiles: Map<string, TileField>
      breaks: TerrainBreakNode[]
      contextHeight: number
      extent: readonly [number, number, number, number]
      breakAuthority?: BreakAuthority
    }
  | { kind: 'union'; a: TerrainField; b: TerrainField }
  | { kind: 'preview'; preview: TerrainField; persisted: TerrainField; hasBreaks: boolean }

const verticalRangeSpecs = new WeakMap<TerrainField, VerticalRangeSpec>()
const authorityBases = new WeakMap<TerrainField, TerrainField>()

/** Legacy base field identity backing a terrain authority, or undefined when tile-only / standalone. */
export function terrainBaseIdentityOf(field: TerrainField): TerrainField | undefined {
  return authorityBases.get(field)
}

/** True when `field` wraps a live sculpt preview overlay (including union halves around ramp cuts). */
export function isTerrainPreviewField(field: TerrainField): boolean {
  const spec = verticalRangeSpecs.get(field)
  if (!spec) return false
  if (spec.kind === 'preview') return true
  if (spec.kind === 'union') return isTerrainPreviewField(spec.a) || isTerrainPreviewField(spec.b)
  return false
}

/** Exact world XZ extent of an authority/preview field without precision loss from extreme origins. */
export function terrainWorldExtent(field: TerrainField): readonly [number, number, number, number] {
  const spec = verticalRangeSpecs.get(field)
  if (spec?.kind === 'authority') return spec.extent
  if (spec?.kind === 'union') {
    const a = terrainWorldExtent(spec.a)
    const b = terrainWorldExtent(spec.b)
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]
  }
  if (spec?.kind === 'preview') {
    const p = terrainWorldExtent(spec.persisted)
    const px0 = spec.preview.origin[0]
    const pz0 = spec.preview.origin[1]
    const px1 = px0 + Math.max(0, spec.preview.cols - 1) * spec.preview.spacing
    const pz1 = pz0 + Math.max(0, spec.preview.rows - 1) * spec.preview.spacing
    return [Math.min(p[0], px0), Math.min(p[1], pz0), Math.max(p[2], px1), Math.max(p[3], pz1)]
  }
  const fx0 = field.origin[0]
  const fz0 = field.origin[1]
  return [
    fx0,
    fz0,
    fx0 + Math.max(0, field.cols - 1) * field.spacing,
    fz0 + Math.max(0, field.rows - 1) * field.spacing,
  ]
}

function breakSidesAt(
  breaks: readonly TerrainBreakNode[],
  x: number,
  z: number,
): TerrainBreakSide[] {
  if (breaks.length === 1) return [terrainBreakSideAt(breaks[0] as TerrainBreakNode, x, z)]
  const sides = new Array<TerrainBreakSide>(breaks.length)
  for (let i = 0; i < breaks.length; i++) {
    sides[i] = terrainBreakSideAt(breaks[i] as TerrainBreakNode, x, z)
  }
  return sides
}

function regionContext(
  authority: BreakAuthority,
  sides: TerrainBreakSide[],
  accepts: (x: number, z: number) => boolean,
): number {
  const key = sides.join(',')
  const cached = authority.contextByRegion.get(key)
  if (cached !== undefined) return cached
  let context = 0
  const base = authority.base
  if (base) {
    for (let r = 0; r < base.rows; r++) {
      for (let c = 0; c < base.cols; c++) {
        if (accepts(base.origin[0] + c * base.spacing, base.origin[1] + r * base.spacing))
          context = Math.min(context, (base.heights[r * base.cols + c] ?? 0) * base.step)
      }
    }
  }
  authority.contextByRegion.set(key, context)
  return context
}

const KEEP_GROUND_MESSAGE =
  'Keep-ground needs a same-side source triangle within 32 grid cells; widen the ground region or give a numeric side.'

/**
 * The triangle tables of a grid, kept for as long as the grid and the breaks are the same
 * objects: editing one tile builds the authority again, and the other 23 tiles' tables are
 * still the tables of their own region.
 */
const flagTables = new WeakMap<
  TerrainField,
  { lineKey: string; regions: Map<string, Uint8Array> }
>()

function regionFlags(
  authority: BreakAuthority,
  field: TerrainField,
  sides: TerrainBreakSide[],
  accepts: (x: number, z: number) => boolean,
): Uint8Array {
  let entry = flagTables.get(field)
  const { breaks, lineKey } = authority
  if (!entry || entry.lineKey !== lineKey) {
    entry = { lineKey, regions: new Map() }
    flagTables.set(field, entry)
  }
  const key = sides.join(',')
  let flags = entry.regions.get(key)
  if (!flags) {
    const cols = field.cols - 1
    const rows = field.rows - 1
    if (cols > 0 && rows > 0 && breaks.length > 0) {
      const fx0 = field.origin[0]
      const fz0 = field.origin[1]
      const fx1 = fx0 + cols * field.spacing
      const fz1 = fz0 + rows * field.spacing
      let allClosedDisjoint = true
      for (let i = 0; i < breaks.length; i++) {
        const b = breaks[i] as TerrainBreakNode
        if (
          !terrainBreakIsClosed(b) ||
          boxCrossesTerrainBreak(b, fx0 - 0.02, fz0 - 0.02, fx1 + 0.02, fz1 + 0.02)
        ) {
          allClosedDisjoint = false
          break
        }
      }
      if (allClosedDisjoint) {
        flags = new Uint8Array(cols * rows * 2)
        // A ring can enclose the entire field without any edge entering it.
        if (accepts(fx0, fz0)) flags.fill(1)
        entry.regions.set(key, flags)
        return flags
      }
    }
    flags = isolatedTriangleFlags(field, accepts, breaks)
    entry.regions.set(key, flags)
  }
  return flags
}

function isolatedSources(
  authority: BreakAuthority,
  sides: TerrainBreakSide[],
  accepts: (x: number, z: number) => boolean,
  x: number,
  z: number,
): ContinuationCandidate[] {
  const { tiles, base } = authority
  return nearContinuationFields(tiles, base, x, z, (field, border, tile) => {
    const flags = regionFlags(authority, field, sides, accepts)
    if (!hasIsolatedTerrainPlaneFlagged(field, flags, x, z)) return null
    const sample = tile ? (c: number, r: number) => tileSample(tiles, tile, c, r) : undefined
    return {
      field,
      border,
      read: (px, pz) => {
        const height = readIsolatedTerrainPlaneFlagged(field, flags, px, pz, px, pz, sample)
        if (height !== null) return height
        refuse('unsupported_geometry', KEEP_GROUND_MESSAGE)
      },
    }
  })
}

function regionGround(
  authority: BreakAuthority,
  sides: TerrainBreakSide[],
  x: number,
  z: number,
): number {
  const { breaks, tiles, base } = authority
  if (authority.fallback && base && borderOf(base, x, z).distance > 0)
    return regionGround(authority.fallback, sides, x, z)
  const accepts = (px: number, pz: number) => {
    for (let i = 0; i < breaks.length; i++)
      if (terrainBreakSideAt(breaks[i] as TerrainBreakNode, px, pz) !== sides[i]) return false
    return true
  }
  // A point a tile covers reads that tile's source triangle alone: the other tiles' planes were
  // searched for and never read.
  const tile = tileAt(tiles, x, z)
  if (tile) {
    const height = readIsolatedTerrainPlaneFlagged(
      tile.field,
      regionFlags(authority, tile.field, sides, accepts),
      x,
      z,
      x,
      z,
      (c, r) => tileSample(tiles, tile, c, r),
    )
    if (height !== null) return height
    refuse(
      'unsupported_geometry',
      'The covering terrain tile has no same-region source triangle for keep-ground.',
    )
  }
  if (base && borderOf(base, x, z).distance === 0) {
    const height = readIsolatedTerrainPlaneFlagged(
      base,
      regionFlags(authority, base, sides, accepts),
      x,
      z,
      x,
      z,
    )
    if (height !== null) return height
    refuse('unsupported_geometry', KEEP_GROUND_MESSAGE)
  }
  const candidates = isolatedSources(authority, sides, accepts, x, z)
  return continuation(candidates, x, z, regionContext(authority, sides, accepts))
}

function regionHeight(
  authority: BreakAuthority,
  sides: TerrainBreakSide[],
  x: number,
  z: number,
): number {
  for (let i = authority.breaks.length - 1; i >= 0; i--) {
    const boundary = authority.breaks[i]
    const side = sides[i]
    if (!boundary || !side) continue
    const value = evaluateNumericBreakSide(boundary, side, x, z)
    if (value !== null) return value
  }
  return regionGround(authority, sides, x, z)
}

function breakSideHeight(
  authority: BreakAuthority,
  boundary: TerrainBreakNode,
  side: TerrainBreakSide,
  x: number,
  z: number,
): number {
  const sides = breakSidesAt(authority.breaks, x, z)
  const index = authority.breaks.findIndex((candidate) => candidate.id === boundary.id)
  if (index >= 0) sides[index] = side
  return regionHeight(authority, sides, x, z)
}

const PROBE_OFFSETS = [0.02, 0.25, 0.6, 1.2]

function probeBreakBounds(
  field: TerrainField,
  breaks: TerrainBreakNode[],
  tiles: Map<string, TileField>,
  base: TerrainField | null,
): [number, number] {
  let lo = Number.POSITIVE_INFINITY
  let hi = Number.NEGATIVE_INFINITY
  const read = field.readHeightAt
  if (
    !read ||
    (!base && tiles.size === 0) ||
    breaks.every((b) => b.left !== 'ground' && b.right !== 'ground')
  )
    return [lo, hi]
  let domX0 = Number.POSITIVE_INFINITY
  let domZ0 = Number.POSITIVE_INFINITY
  let domX1 = Number.NEGATIVE_INFINITY
  let domZ1 = Number.NEGATIVE_INFINITY
  const includeDomain = (source: TerrainField) => {
    const sx0 = source.origin[0]
    const sz0 = source.origin[1]
    const sx1 = sx0 + Math.max(0, source.cols - 1) * source.spacing
    const sz1 = sz0 + Math.max(0, source.rows - 1) * source.spacing
    if (sx0 < domX0) domX0 = sx0
    if (sz0 < domZ0) domZ0 = sz0
    if (sx1 > domX1) domX1 = sx1
    if (sz1 > domZ1) domZ1 = sz1
  }
  if (base) includeDomain(base)
  for (const tile of tiles.values()) includeDomain(tile.field)
  const pad = TERRAIN_CONTINUATION_DISTANCE + (PROBE_OFFSETS.at(-1) ?? 1.2)
  domX0 -= pad
  domZ0 -= pad
  domX1 += pad
  domZ1 += pad

  const probeSpan = (
    a: readonly [number, number],
    b: readonly [number, number],
    infiniteLine: boolean,
  ) => {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (!(length >= 1e-9)) return
    const nx = (b[1] - a[1]) / length
    const nz = -(b[0] - a[0]) / length
    const span = clipSegmentToBox(a[0], a[1], b[0], b[1], domX0, domZ0, domX1, domZ1, infiniteLine)
    if (!span) return
    const [t0, t1] = span
    if (!(Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0)) return
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const segLen = Math.hypot((t1 - t0) * dx, (t1 - t0) * dz)
    const rawCount = Math.ceil(segLen / field.spacing)
    const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(4096, rawCount)) : 1
    for (let k = 0; k <= count; k++) {
      const t = t0 + ((t1 - t0) * k) / count
      const x = a[0] + dx * t
      const z = a[1] + dz * t
      for (const offset of PROBE_OFFSETS)
        for (const sign of [-1, 1]) {
          try {
            const value = read(x + nx * offset * sign, z + nz * offset * sign)
            lo = Math.min(lo, value)
            hi = Math.max(hi, value)
          } catch {
            // a side with no source triangle refuses; there is no height to bound
          }
        }
    }
  }

  for (const boundary of breaks) {
    if (terrainBreakIsStraightOpen(boundary)) {
      probeSpan(
        boundary.line[0] as [number, number],
        boundary.line.at(-1) as [number, number],
        true,
      )
      continue
    }
    for (let i = 0; i < boundary.line.length - 1; i++) {
      probeSpan(
        boundary.line[i] as [number, number],
        boundary.line[i + 1] as [number, number],
        false,
      )
    }
  }
  return [lo, hi]
}

function cloneTerrainBreak(boundary: TerrainBreakNode): TerrainBreakNode {
  const line = boundary.line.map(([x, z]) => Object.freeze([x, z]) as [number, number])
  Object.freeze(line)
  return {
    ...boundary,
    left: Array.isArray(boundary.left) ? [...boundary.left] : boundary.left,
    right: Array.isArray(boundary.right) ? [...boundary.right] : boundary.right,
    line,
  }
}

function withTerrainBreaks(
  field: TerrainField,
  breaks: TerrainBreakNode[],
  tiles: Map<string, TileField>,
  base: TerrainField | null,
  fallback?: BreakAuthority,
): TerrainField {
  if (!breaks.length) return field
  const safeBreaks = fallback ? breaks : breaks.map(cloneTerrainBreak)
  const authority: BreakAuthority = {
    breaks: safeBreaks,
    lineKey: breaksLineKey(safeBreaks),
    tiles,
    base,
    contextByRegion: new Map(),
    fallback,
  }
  const numeric = safeBreaks.flatMap((boundary) =>
    [boundary.left, boundary.right].flatMap((value) =>
      typeof value === 'number' ? [value] : Array.isArray(value) ? value : [],
    ),
  )
  const bounds = field.heightBounds ?? [0, 0]
  const result: TerrainField & { heightBounds: [number, number] } = {
    ...field,
    terrainBreaks: safeBreaks,
    heightBounds: [Math.min(bounds[0], ...numeric), Math.max(bounds[1], ...numeric)],
    readHeightAt: (x, z) => regionHeight(authority, breakSidesAt(safeBreaks, x, z), x, z),
    readHeightInRegion: (ox, oz, x, z) =>
      regionHeight(authority, breakSidesAt(safeBreaks, ox, oz), x, z),
    readHeightOnSide: (boundary, side, x, z) => breakSideHeight(authority, boundary, side, x, z),
  }
  // Ground kept beside a break is read from a plane through the nearest same-side triangle, which
  // runs a little past its samples: take the reads along each break, both sides, into the bounds.
  if (!fallback) {
    const probed = probeBreakBounds(result, safeBreaks, tiles, base)
    result.heightBounds = [
      Math.min(result.heightBounds[0], probed[0]),
      Math.max(result.heightBounds[1], probed[1]),
    ]
  }
  breakAuthorities.set(result, authority)
  return result
}

function authorityOver(
  site: TerrainSite,
  base: TerrainField | null,
  tiles: Map<string, TileField>,
  breaks: TerrainBreakNode[],
): TerrainField | null {
  if (!base && tiles.size === 0 && !breaks.length) return null
  const contextHeight = terrainContextHeightOf(base)
  const fields = [...tiles.values()].map((tile) => tile.field)
  if (base) fields.push(base)
  const unchangedLayout =
    base &&
    tiles.size === 0 &&
    (site.polygon?.points ?? []).every(([x, z]) => borderOf(base, x, z).distance === 0)
  const extentSite = breaks.length
    ? {
        ...site,
        polygon: {
          type: 'polygon' as const,
          points: [...(site.polygon?.points ?? []), ...breaks.flatMap((boundary) => boundary.line)],
        },
      }
    : site
  const layout = unchangedLayout
    ? {
        origin: base.origin,
        cols: base.cols,
        rows: base.rows,
        extent: [
          base.origin[0],
          base.origin[1],
          base.origin[0] + Math.max(0, base.cols - 1) * base.spacing,
          base.origin[1] + Math.max(0, base.rows - 1) * base.spacing,
        ] as const,
      }
    : unionExtent(extentSite, fields)
  const field: TerrainField = {
    origin: layout.origin,
    cols: layout.cols,
    rows: layout.rows,
    spacing: unchangedLayout ? base.spacing : DEFAULT_TERRAIN_SPACING,
    step: base?.step ?? fields[0]?.step ?? DEFAULT_TERRAIN_STEP,
    heights: unchangedLayout ? base.heights : new Int16Array(0),
    // A lot of legacy ground alone keeps the bounds it always had; tiles and breaks get true ones.
    heightBounds:
      tiles.size > 0 || breaks.length > 0
        ? tightHeightBounds(boundsSources(tiles, base), contextHeight)
        : authorityHeightBounds(fields),
    contextHeight,
    readHeightAt: (x, z) => {
      const tile = tileAt(tiles, x, z)
      if (tile) return tileHeight(tiles, tile, x, z)
      if (base && borderOf(base, x, z).distance === 0) return heightAt(base, x, z)
      const candidates = nearContinuationFields(tiles, base, x, z, (sourceField, border, tile) => ({
        field: sourceField,
        border,
        read: tile
          ? (px, pz) => tileHeight(tiles, tile, px, pz)
          : (px, pz) => heightAt(sourceField, px, pz),
      }))
      return continuation(candidates, x, z, contextHeight)
    },
  }
  const authority = withTerrainBreaks(field, breaks, tiles, base)
  if (base) {
    authorityBases.set(field, base)
    authorityBases.set(authority, base)
  }
  const breakAuthority = breakAuthorities.get(authority)
  if (tiles.size > 0 || breaks.length > 0) tightBounds.add(authority)
  verticalRangeSpecs.set(authority, {
    kind: 'authority',
    base,
    tiles,
    breaks: breakAuthority?.breaks ?? [],
    contextHeight,
    extent: layout.extent,
    breakAuthority,
  })
  return authority
}

/** The tiles with the ramps' graded samples put back, or null when none is still as graded. */
function tilesBeforeGrading(
  tiles: Map<string, TileField>,
  samples: readonly GradedSample[],
): Map<string, TileField> | null {
  const heights = new Map<string, Int16Array>()
  const owners = (coordinate: number) => {
    const index = Math.floor(coordinate / TERRAIN_TILE_SIZE)
    return coordinate === index * TERRAIN_TILE_SIZE ? [index - 1, index] : [index]
  }
  for (const { x, z, previousM, appliedM } of samples) {
    for (const ix of owners(x)) {
      for (const iz of owners(z)) {
        const key = `${ix},${iz}`
        const tile = tiles.get(key)
        if (!tile) continue
        const { field } = tile
        const col = (x - field.origin[0]) / field.spacing
        const row = (z - field.origin[1]) / field.spacing
        if (!Number.isInteger(col) || !Number.isInteger(row)) continue
        if (col < 0 || row < 0 || col >= field.cols || row >= field.rows) continue
        const index = row * field.cols + col
        // Ground sculpted since the grading is the person's own and stays.
        if (Math.abs((field.heights[index] ?? 0) * field.step - appliedM) > field.step / 2) continue
        let own = heights.get(key)
        if (!own) {
          own = new Int16Array(field.heights)
          heights.set(key, own)
        }
        own[index] = Math.max(-32768, Math.min(32767, Math.round(previousM / field.step)))
      }
    }
  }
  if (!heights.size) return null
  const before = new Map(tiles)
  for (const [key, own] of heights) {
    const tile = tiles.get(key) as TileField
    before.set(key, { ...tile, field: { ...tile.field, heights: own } })
  }
  return before
}

/**
 * The ground beside a graded ramp is the natural ground, read up to the corridor's own edge; the
 * corridor keeps the graded samples. Without this a lattice triangle that straddles the edge
 * mixes lowered and natural samples, and every reader (the mesh, the pointer ray, the lawn, the
 * normals) sees the ground dip toward the roadway by up to a cell along a curved edge.
 */
function withRampCuts(
  graded: TerrainField,
  natural: TerrainField,
  cuts: readonly RampCut[],
): TerrainField {
  const inGradedCorridor = (x: number, z: number) => cuts.some((cut) => insideRampCut(cut, x, z))
  const bounds: [number, number] = [
    Math.min(graded.heightBounds?.[0] ?? 0, natural.heightBounds?.[0] ?? 0),
    Math.max(graded.heightBounds?.[1] ?? 0, natural.heightBounds?.[1] ?? 0),
  ]
  const gradedOnSide = graded.readHeightOnSide
  const naturalOnSide = natural.readHeightOnSide
  const read = (field: TerrainField, x: number, z: number) =>
    (field.readHeightAt as (x: number, z: number) => number)(x, z)
  const result: TerrainField = {
    ...graded,
    heightBounds: bounds,
    readStoredHeightAt: (x, z) => read(graded, x, z),
    readHeightAt: (x, z) => read(inGradedCorridor(x, z) ? graded : natural, x, z),
    // A region is the one its origin lies in: a vertex on the corridor's edge takes its normal
    // from the natural ground on both sides of it.
    readHeightInRegion: (ox, oz, x, z) => {
      const field = inGradedCorridor(ox, oz) ? graded : natural
      return field.readHeightInRegion ? field.readHeightInRegion(ox, oz, x, z) : read(field, x, z)
    },
    ...(gradedOnSide && naturalOnSide
      ? {
          readHeightOnSide: (
            boundary: TerrainBreakNode,
            side: TerrainBreakSide,
            x: number,
            z: number,
          ) => (inGradedCorridor(x, z) ? gradedOnSide : naturalOnSide)(boundary, side, x, z),
        }
      : {}),
  }
  const authority = breakAuthorities.get(graded)
  if (authority) breakAuthorities.set(result, authority)
  const base = authorityBases.get(graded) ?? authorityBases.get(natural)
  if (base) authorityBases.set(result, base)
  if (tightBounds.has(graded)) tightBounds.add(result)
  rampCutHalves.set(result, { graded, natural, cuts })
  verticalRangeSpecs.set(result, { kind: 'union', a: graded, b: natural })
  return result
}

export function terrainAuthorityField(
  site: TerrainSite,
  base: TerrainField | null,
  nodes?: TerrainNodes,
): TerrainField | null {
  const breaks = terrainBreaksOf(site, nodes)
  const tiles = new Map<string, TileField>()
  for (const tile of terrainTilesOf(site, nodes)) {
    const field = tileFieldOf(tile)
    const key = `${tile.ix},${tile.iz}`
    if (field && !tiles.has(key)) tiles.set(key, { ix: tile.ix, iz: tile.iz, field })
  }
  const graded = authorityOver(site, base, tiles, breaks)
  if (!graded || !tiles.size) return graded
  const rawRamps = rampsGradingOf(site, nodes)
  if (!rawRamps.length) return graded
  const ramps = !nodes || !isImmutableNodeRecord(nodes) ? structuredClone(rawRamps) : rawRamps
  const cuts = ramps.flatMap((ramp) => rampCutOf(ramp) ?? [])
  const before = cuts.length
    ? tilesBeforeGrading(tiles, gradedSamplesOf(cuts.map((cut) => cut.ramp)))
    : null
  if (!before) return graded
  const natural = authorityOver(site, base, before, breaks)
  return natural ? withRampCuts(graded, natural, cuts) : graded
}

const previewFields = new WeakMap<TerrainField, WeakMap<TerrainField, TerrainField>>()
const NO_PERSISTED = {} as TerrainField

/**
 * A live edit overrides only its bounded working rectangle, not the rest of the scene.
 *
 * One field for one pair: every ground mesh, the skirt and each break ask for the same preview on
 * every dab, and making it reads every sample of the edit for its bounds (a 480 m lot is 954 000
 * samples, asked for 258 times a dab).
 */
export function terrainPreviewField(
  preview: TerrainField,
  persisted: TerrainField | null,
): TerrainField {
  if (preview === persisted) return persisted
  let made = previewFields.get(preview)
  if (!made) {
    made = new WeakMap()
    previewFields.set(preview, made)
  }
  const key = persisted ?? NO_PERSISTED
  let field = made.get(key)
  if (!field) {
    field = makeTerrainPreviewField(preview, persisted)
    made.set(key, field)
  }
  return field
}

function makeTerrainPreviewField(
  preview: TerrainField,
  persisted: TerrainField | null,
): TerrainField {
  // Each ground is previewed on its own, so outside the stroke's rectangle the ground beside a
  // ramp stays natural (the break branch below would fall back to the graded tiles for all of it).
  const halves = persisted ? rampCutHalves.get(persisted) : undefined
  if (halves)
    return withRampCuts(
      terrainPreviewField(preview, halves.graded),
      terrainPreviewField(preview, halves.natural),
      halves.cuts,
    )
  if (!persisted) {
    const result: TerrainField = {
      ...preview,
      heightBounds: authorityHeightBounds([preview]),
      contextHeight: TERRAIN_CONTEXT_HEIGHT,
      readHeightAt: (x, z) => {
        const border = borderOf(preview, x, z)
        return border.distance === 0
          ? heightAt(preview, x, z)
          : border.distance >= TERRAIN_CONTINUATION_DISTANCE
            ? TERRAIN_CONTEXT_HEIGHT
            : continuedHeight(
                preview,
                (px, pz) => heightAt(preview, px, pz),
                x,
                z,
                border,
                TERRAIN_CONTEXT_HEIGHT,
              )
      },
    }
    authorityBases.set(result, preview)
    verticalRangeSpecs.set(result, {
      kind: 'authority',
      base: preview,
      tiles: new Map(),
      breaks: [],
      contextHeight: TERRAIN_CONTEXT_HEIGHT,
      extent: [
        preview.origin[0],
        preview.origin[1],
        preview.origin[0] + Math.max(0, preview.cols - 1) * preview.spacing,
        preview.origin[1] + Math.max(0, preview.rows - 1) * preview.spacing,
      ] as const,
    })
    return result
  }
  // Outside its rectangle the preview reads the persisted ground, so against true persisted
  // bounds only the preview's own samples add to them.
  const previewBounds = tightBounds.has(persisted)
    ? tightHeightBounds(
        [{ field: preview, exposed: [true, true, true, true] }],
        TERRAIN_CONTEXT_HEIGHT,
      )
    : authorityHeightBounds([preview])
  const persistedBounds = persisted.heightBounds ?? authorityHeightBounds([persisted])
  const field: TerrainField = {
    ...persisted,
    heightBounds: [
      Math.min(previewBounds[0], persistedBounds[0]),
      Math.max(previewBounds[1], persistedBounds[1]),
    ],
    readHeightAt: (x, z) =>
      borderOf(preview, x, z).distance === 0 ? heightAt(preview, x, z) : heightAt(persisted, x, z),
  }
  const authority = breakAuthorities.get(persisted)
  const result = authority
    ? withTerrainBreaks(field, authority.breaks, new Map(), preview, authority)
    : field
  const persistedBase = authorityBases.get(persisted)
  if (persistedBase) authorityBases.set(result, persistedBase)
  if (tightBounds.has(persisted)) tightBounds.add(result)
  verticalRangeSpecs.set(result, {
    kind: 'preview',
    preview,
    persisted,
    hasBreaks: Boolean(authority),
  })
  return result
}

type ContinuationMask = {
  west: number
  east: number
  north: number
  south: number
  nw: number
  ne: number
  sw: number
  se: number
}

function extendBorderVertex(
  h: number,
  gx: number | undefined,
  gz: number | undefined,
  onWest: boolean,
  onEast: boolean,
  onNorth: boolean,
  onSouth: boolean,
  ctx: number,
  mask: ContinuationMask,
  acc: VerticalRange,
): void {
  const include = (value: number) => {
    if (value < acc.minY) acc.minY = value
    if (value > acc.maxY) acc.maxY = value
  }
  const evalContinued = (slope: number, t: number) =>
    ctx +
    (h - ctx) * (1 - 3 * t * t + 2 * t * t * t) +
    TERRAIN_CONTINUATION_DISTANCE * slope * t * (1 - t) * (1 - t)
  const reach = (gLow: number, gHigh: number, tMax: number) => {
    if (!(tMax > 0)) return
    const clampedMax = Math.min(1, tMax)
    include(h)
    include(evalContinued(gLow, clampedMax))
    include(evalContinued(gHigh, clampedMax))
    if (clampedMax >= 1) include(ctx)
    for (const g of gLow === gHigh ? [gLow] : [gLow, gHigh]) {
      const denom = 6 * (h - ctx) + 3 * TERRAIN_CONTINUATION_DISTANCE * g
      if (Math.abs(denom) <= 1e-12) continue
      const t = (TERRAIN_CONTINUATION_DISTANCE * g) / denom
      if (t > 0 && t < clampedMax) include(evalContinued(g, t))
    }
  }
  if (onWest && mask.west > 0 && gx !== undefined) reach(gx, gx, mask.west)
  if (onEast && mask.east > 0 && gx !== undefined) reach(gx, gx, mask.east)
  if (onNorth && mask.north > 0 && gz !== undefined) reach(gz, gz, mask.north)
  if (onSouth && mask.south > 0 && gz !== undefined) reach(gz, gz, mask.south)
  if (gx !== undefined && gz !== undefined) {
    const cornerMax = Math.max(
      onWest && onNorth ? mask.nw : 0,
      onEast && onNorth ? mask.ne : 0,
      onWest && onSouth ? mask.sw : 0,
      onEast && onSouth ? mask.se : 0,
    )
    if (cornerMax > 0) {
      const [low, high] = quadrantSlope(gx, gz)
      reach(low, high, cornerMax)
    }
  }
}

function anyMaskActive(mask: ContinuationMask): boolean {
  return (
    mask.west > 0 ||
    mask.east > 0 ||
    mask.north > 0 ||
    mask.south > 0 ||
    mask.nw > 0 ||
    mask.ne > 0 ||
    mask.sw > 0 ||
    mask.se > 0
  )
}

function extendAnalyticalContinuation(
  source: TerrainField,
  sampleAt: (col: number, row: number) => number,
  ctx: number,
  mask: ContinuationMask,
  acc: VerticalRange,
): void {
  if (!anyMaskActive(mask)) return
  const { cols, rows, spacing } = source
  if (cols <= 0 || rows <= 0) return
  const hasWestCorner = mask.nw > 0 || mask.sw > 0
  const hasEastCorner = mask.ne > 0 || mask.se > 0
  const hasNorthCorner = mask.nw > 0 || mask.ne > 0
  const hasSouthCorner = mask.sw > 0 || mask.se > 0
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const onWest = c === 0
      const onEast = c === cols - 1
      const onNorth = r === 0
      const onSouth = r === rows - 1
      if (!(onWest || onEast || onNorth || onSouth)) {
        c = cols - 2
        continue
      }
      const needEdge =
        (onWest && mask.west > 0) ||
        (onEast && mask.east > 0) ||
        (onNorth && mask.north > 0) ||
        (onSouth && mask.south > 0)
      const needCorner =
        (onWest && onNorth && mask.nw > 0) ||
        (onEast && onNorth && mask.ne > 0) ||
        (onWest && onSouth && mask.sw > 0) ||
        (onEast && onSouth && mask.se > 0)
      if (!(needEdge || needCorner)) continue
      const h = sampleAt(c, r)
      const gx =
        cols < 2
          ? 0
          : onWest && (mask.west > 0 || hasWestCorner)
            ? (h - sampleAt(1, r)) / spacing
            : onEast && (mask.east > 0 || hasEastCorner)
              ? (h - sampleAt(cols - 2, r)) / spacing
              : undefined
      const gz =
        rows < 2
          ? 0
          : onNorth && (mask.north > 0 || hasNorthCorner)
            ? (h - sampleAt(c, 1)) / spacing
            : onSouth && (mask.south > 0 || hasSouthCorner)
              ? (h - sampleAt(c, rows - 2)) / spacing
              : undefined
      extendBorderVertex(h, gx, gz, onWest, onEast, onNorth, onSouth, ctx, mask, acc)
    }
  }
}

function scanFieldHeights(field: TerrainField, acc: VerticalRange): void {
  const { heights, step } = field
  for (let i = 0; i < heights.length; i += 1) {
    const h = (heights[i] ?? 0) * step
    if (h < acc.minY) acc.minY = h
    if (h > acc.maxY) acc.maxY = h
  }
}

function scanFieldBox(
  target: TerrainField,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  acc: VerticalRange,
): void {
  const eps = 1e-9
  const c0 = Math.max(0, Math.floor((x0 - target.origin[0]) / target.spacing - eps))
  const c1 = Math.min(target.cols - 1, Math.ceil((x1 - target.origin[0]) / target.spacing + eps))
  const r0 = Math.max(0, Math.floor((z0 - target.origin[1]) / target.spacing - eps))
  const r1 = Math.min(target.rows - 1, Math.ceil((z1 - target.origin[1]) / target.spacing + eps))
  if (
    Number.isSafeInteger(c0) &&
    Number.isSafeInteger(c1 + 1) &&
    Number.isSafeInteger(r0) &&
    Number.isSafeInteger(r1 + 1)
  ) {
    for (let row = r0; row <= r1; row += 1) {
      for (let col = c0; col <= c1; col += 1) {
        const h = heightAtSample(target, col, row)
        if (h < acc.minY) acc.minY = h
        if (h > acc.maxY) acc.maxY = h
      }
    }
    return
  }
  const s = target.spacing
  const wCols = Math.ceil((x1 - x0) / s)
  const wRows = Math.ceil((z1 - z0) / s)
  if (
    Number.isSafeInteger(wCols) &&
    Number.isSafeInteger(wRows) &&
    wCols >= 0 &&
    wRows >= 0 &&
    (wCols + 1) * (wRows + 1) <= 16_384 &&
    x0 + s !== x0 &&
    z0 + s !== z0
  ) {
    for (let dr = 0; dr <= wRows; dr += 1) {
      const z = dr === wRows ? z1 : Math.min(z1, z0 + dr * s)
      for (let dc = 0; dc <= wCols; dc += 1) {
        const x = dc === wCols ? x1 : Math.min(x1, x0 + dc * s)
        const h = heightAt(target, x, z)
        if (h < acc.minY) acc.minY = h
        if (h > acc.maxY) acc.maxY = h
      }
    }
    return
  }
  for (const [px, pz] of [
    [x0, z0],
    [x1, z0],
    [x0, z1],
    [x1, z1],
    [(x0 + x1) / 2, (z0 + z1) / 2],
  ] as const) {
    const h = heightAt(target, px, pz)
    if (h < acc.minY) acc.minY = h
    if (h > acc.maxY) acc.maxY = h
  }
}

function tileContinuationMask(
  tile: TileField,
  tiles: Map<string, TileField>,
  base: TerrainField | null,
  fx0: number,
  fz0: number,
  fx1: number,
  fz1: number,
): ContinuationMask {
  const tx0 = tile.field.origin[0]
  const tz0 = tile.field.origin[1]
  const tx1 = tx0 + Math.max(0, tile.field.cols - 1) * tile.field.spacing
  const tz1 = tz0 + Math.max(0, tile.field.rows - 1) * tile.field.spacing
  const baseX0 = base ? base.origin[0] : 0
  const baseZ0 = base ? base.origin[1] : 0
  const baseX1 = base ? baseX0 + Math.max(0, base.cols - 1) * base.spacing : -1
  const baseZ1 = base ? baseZ0 + Math.max(0, base.rows - 1) * base.spacing : -1

  const maxUncoveredRatio = (
    dxLo: number,
    dxHi: number,
    dzLo: number,
    dzHi: number,
    clipX0: number,
    clipZ0: number,
    clipX1: number,
    clipZ1: number,
  ): number => {
    if (clipX1 <= clipX0 || clipZ1 <= clipZ0) return 0
    let maxDist = 0
    for (let dx = dxLo; dx <= dxHi; dx += 1) {
      const nx = tile.ix + dx
      const bx0 = nx * TERRAIN_TILE_SIZE
      const bx1 = bx0 + TERRAIN_TILE_SIZE
      const ix0 = Math.max(bx0, clipX0)
      const ix1 = Math.min(bx1, clipX1)
      if (ix1 <= ix0) continue
      for (let dz = dzLo; dz <= dzHi; dz += 1) {
        const nz = tile.iz + dz
        const bz0 = nz * TERRAIN_TILE_SIZE
        const bz1 = bz0 + TERRAIN_TILE_SIZE
        const iz0 = Math.max(bz0, clipZ0)
        const iz1 = Math.min(bz1, clipZ1)
        if (iz1 <= iz0 || tiles.has(`${nx},${nz}`)) continue
        const parts = base
          ? subtractBox(ix0, iz0, ix1, iz1, baseX0, baseZ0, baseX1, baseZ1)
          : ([[ix0, iz0, ix1, iz1]] as const)
        for (const [ux0, uz0, ux1, uz1] of parts) {
          const distX = Math.max(0, tx0 - ux0, ux1 - tx1)
          const distZ = Math.max(0, tz0 - uz0, uz1 - tz1)
          const dist = Math.hypot(distX, distZ)
          if (dist > maxDist) maxDist = dist
        }
      }
    }
    return Math.min(1, maxDist / TERRAIN_CONTINUATION_DISTANCE)
  }

  return {
    west:
      fx0 < tx0
        ? maxUncoveredRatio(
            -CONTINUATION_TILE_RADIUS,
            -1,
            0,
            0,
            fx0,
            Math.max(fz0, tz0),
            tx0,
            Math.min(fz1, tz1),
          )
        : 0,
    east:
      fx1 > tx1
        ? maxUncoveredRatio(
            1,
            CONTINUATION_TILE_RADIUS,
            0,
            0,
            tx1,
            Math.max(fz0, tz0),
            fx1,
            Math.min(fz1, tz1),
          )
        : 0,
    north:
      fz0 < tz0
        ? maxUncoveredRatio(
            0,
            0,
            -CONTINUATION_TILE_RADIUS,
            -1,
            Math.max(fx0, tx0),
            fz0,
            Math.min(fx1, tx1),
            tz0,
          )
        : 0,
    south:
      fz1 > tz1
        ? maxUncoveredRatio(
            0,
            0,
            1,
            CONTINUATION_TILE_RADIUS,
            Math.max(fx0, tx0),
            tz1,
            Math.min(fx1, tx1),
            fz1,
          )
        : 0,
    nw:
      fx0 < tx0 && fz0 < tz0
        ? maxUncoveredRatio(
            -CONTINUATION_TILE_RADIUS,
            -1,
            -CONTINUATION_TILE_RADIUS,
            -1,
            fx0,
            fz0,
            tx0,
            tz0,
          )
        : 0,
    ne:
      fx1 > tx1 && fz0 < tz0
        ? maxUncoveredRatio(
            1,
            CONTINUATION_TILE_RADIUS,
            -CONTINUATION_TILE_RADIUS,
            -1,
            tx1,
            fz0,
            fx1,
            tz0,
          )
        : 0,
    sw:
      fx0 < tx0 && fz1 > tz1
        ? maxUncoveredRatio(
            -CONTINUATION_TILE_RADIUS,
            -1,
            1,
            CONTINUATION_TILE_RADIUS,
            fx0,
            tz1,
            tx0,
            fz1,
          )
        : 0,
    se:
      fx1 > tx1 && fz1 > tz1
        ? maxUncoveredRatio(
            1,
            CONTINUATION_TILE_RADIUS,
            1,
            CONTINUATION_TILE_RADIUS,
            tx1,
            tz1,
            fx1,
            fz1,
          )
        : 0,
  }
}

function tilesCoverExtent(
  tiles: Map<string, TileField>,
  fx0: number,
  fz0: number,
  fx1: number,
  fz1: number,
): boolean {
  if (tiles.size === 0 || fx1 <= fx0 || fz1 <= fz0) return false
  const tx0 = Math.floor(fx0 / TERRAIN_TILE_SIZE)
  const tz0 = Math.floor(fz0 / TERRAIN_TILE_SIZE)
  const tx1 = Math.ceil(fx1 / TERRAIN_TILE_SIZE) - 1
  const tz1 = Math.ceil(fz1 / TERRAIN_TILE_SIZE) - 1
  if (
    !Number.isSafeInteger(tx0) ||
    !Number.isSafeInteger(tx1) ||
    !Number.isSafeInteger(tz0) ||
    !Number.isSafeInteger(tz1)
  ) {
    return false
  }
  if ((tx1 - tx0 + 1) * (tz1 - tz0 + 1) > tiles.size) return false
  for (let ix = tx0; ix <= tx1; ix += 1) {
    for (let iz = tz0; iz <= tz1; iz += 1) {
      if (!tiles.has(`${ix},${iz}`)) return false
    }
  }
  return true
}

function baseContinuationMask(
  base: TerrainField,
  tiles: Map<string, TileField>,
  fx0: number,
  fz0: number,
  fx1: number,
  fz1: number,
): ContinuationMask {
  const bx0 = base.origin[0]
  const bz0 = base.origin[1]
  const bx1 = bx0 + Math.max(0, base.cols - 1) * base.spacing
  const bz1 = bz0 + Math.max(0, base.rows - 1) * base.spacing
  const grid = tileGridOf(tiles)
  const uncoveredRatio = (x0: number, z0: number, x1: number, z1: number): number => {
    if (x1 < x0 || z1 < z0 || (x1 === x0 && z1 === z0)) return 0
    if (tiles.size === 0) {
      const distX = Math.max(0, bx0 - x0, x1 - bx1)
      const distZ = Math.max(0, bz0 - z0, z1 - bz1)
      return Math.min(1, Math.hypot(distX, distZ) / TERRAIN_CONTINUATION_DISTANCE)
    }
    if (x1 === x0) {
      const tz0 = Math.floor(z0 / TERRAIN_TILE_SIZE)
      const tz1 = Math.ceil(z1 / TERRAIN_TILE_SIZE) - 1
      const ix = Math.floor(x0 / TERRAIN_TILE_SIZE)
      const onX = x0 === ix * TERRAIN_TILE_SIZE
      if (
        Number.isSafeInteger(ix) &&
        Number.isSafeInteger(tz0) &&
        Number.isSafeInteger(tz1) &&
        tz1 - tz0 + 1 <= 4096
      ) {
        let best = 0
        for (let iz = tz0; iz <= tz1; iz += 1) {
          if (tileInGrid(tiles, grid, ix, iz) || (onX && tileInGrid(tiles, grid, ix - 1, iz)))
            continue
          const cz0 = Math.max(z0, iz * TERRAIN_TILE_SIZE)
          const cz1 = Math.min(z1, (iz + 1) * TERRAIN_TILE_SIZE)
          if (cz1 <= cz0) continue
          const distZ = Math.max(0, bz0 - cz0, cz1 - bz1)
          const ratio = Math.min(1, distZ / TERRAIN_CONTINUATION_DISTANCE)
          if (ratio > best) best = ratio
          if (best >= 1) return 1
        }
        return best
      }
      return Math.min(1, Math.max(0, bz0 - z0, z1 - bz1) / TERRAIN_CONTINUATION_DISTANCE)
    }
    if (z1 === z0) {
      const tx0 = Math.floor(x0 / TERRAIN_TILE_SIZE)
      const tx1 = Math.ceil(x1 / TERRAIN_TILE_SIZE) - 1
      const iz = Math.floor(z0 / TERRAIN_TILE_SIZE)
      const onZ = z0 === iz * TERRAIN_TILE_SIZE
      if (
        Number.isSafeInteger(iz) &&
        Number.isSafeInteger(tx0) &&
        Number.isSafeInteger(tx1) &&
        tx1 - tx0 + 1 <= 4096
      ) {
        let best = 0
        for (let ix = tx0; ix <= tx1; ix += 1) {
          if (tileInGrid(tiles, grid, ix, iz) || (onZ && tileInGrid(tiles, grid, ix, iz - 1)))
            continue
          const cx0 = Math.max(x0, ix * TERRAIN_TILE_SIZE)
          const cx1 = Math.min(x1, (ix + 1) * TERRAIN_TILE_SIZE)
          if (cx1 <= cx0) continue
          const distX = Math.max(0, bx0 - cx0, cx1 - bx1)
          const ratio = Math.min(1, distX / TERRAIN_CONTINUATION_DISTANCE)
          if (ratio > best) best = ratio
          if (best >= 1) return 1
        }
        return best
      }
      return Math.min(1, Math.max(0, bx0 - x0, x1 - bx1) / TERRAIN_CONTINUATION_DISTANCE)
    }
    if (tilesCoverExtent(tiles, x0, z0, x1, z1)) return 0
    const tx0 = Math.floor(x0 / TERRAIN_TILE_SIZE)
    const tx1 = Math.ceil(x1 / TERRAIN_TILE_SIZE) - 1
    const tz0 = Math.floor(z0 / TERRAIN_TILE_SIZE)
    const tz1 = Math.ceil(z1 / TERRAIN_TILE_SIZE) - 1
    if (
      Number.isSafeInteger(tx0) &&
      Number.isSafeInteger(tx1) &&
      Number.isSafeInteger(tz0) &&
      Number.isSafeInteger(tz1) &&
      (tx1 - tx0 + 1) * (tz1 - tz0 + 1) <= 4096
    ) {
      let best = 0
      for (let ix = tx0; ix <= tx1; ix += 1) {
        const bxTile0 = ix * TERRAIN_TILE_SIZE
        const cx0 = Math.max(x0, bxTile0)
        const cx1 = Math.min(x1, bxTile0 + TERRAIN_TILE_SIZE)
        if (cx1 <= cx0) continue
        for (let iz = tz0; iz <= tz1; iz += 1) {
          if (tileInGrid(tiles, grid, ix, iz)) continue
          const bzTile0 = iz * TERRAIN_TILE_SIZE
          const cz0 = Math.max(z0, bzTile0)
          const cz1 = Math.min(z1, bzTile0 + TERRAIN_TILE_SIZE)
          if (cz1 <= cz0) continue
          const distX = Math.max(0, bx0 - cx0, cx1 - bx1)
          const distZ = Math.max(0, bz0 - cz0, cz1 - bz1)
          const ratio = Math.min(1, Math.hypot(distX, distZ) / TERRAIN_CONTINUATION_DISTANCE)
          if (ratio > best) best = ratio
          if (best >= 1) return 1
        }
      }
      return best
    }
    const distX = Math.max(0, bx0 - x0, x1 - bx1)
    const distZ = Math.max(0, bz0 - z0, z1 - bz1)
    return Math.min(1, Math.hypot(distX, distZ) / TERRAIN_CONTINUATION_DISTANCE)
  }
  return {
    west:
      fx0 < bx0
        ? uncoveredRatio(
            Math.max(fx0, bx0 - TERRAIN_CONTINUATION_DISTANCE),
            Math.max(fz0, bz0),
            bx0,
            Math.min(fz1, bz1),
          )
        : 0,
    east:
      fx1 > bx1
        ? uncoveredRatio(
            bx1,
            Math.max(fz0, bz0),
            Math.min(fx1, bx1 + TERRAIN_CONTINUATION_DISTANCE),
            Math.min(fz1, bz1),
          )
        : 0,
    north:
      fz0 < bz0
        ? uncoveredRatio(
            Math.max(fx0, bx0),
            Math.max(fz0, bz0 - TERRAIN_CONTINUATION_DISTANCE),
            Math.min(fx1, bx1),
            bz0,
          )
        : 0,
    south:
      fz1 > bz1
        ? uncoveredRatio(
            Math.max(fx0, bx0),
            bz1,
            Math.min(fx1, bx1),
            Math.min(fz1, bz1 + TERRAIN_CONTINUATION_DISTANCE),
          )
        : 0,
    nw:
      fx0 < bx0 && fz0 < bz0
        ? uncoveredRatio(
            Math.max(fx0, bx0 - TERRAIN_CONTINUATION_DISTANCE),
            Math.max(fz0, bz0 - TERRAIN_CONTINUATION_DISTANCE),
            bx0,
            bz0,
          )
        : 0,
    ne:
      fx1 > bx1 && fz0 < bz0
        ? uncoveredRatio(
            bx1,
            Math.max(fz0, bz0 - TERRAIN_CONTINUATION_DISTANCE),
            Math.min(fx1, bx1 + TERRAIN_CONTINUATION_DISTANCE),
            bz0,
          )
        : 0,
    sw:
      fx0 < bx0 && fz1 > bz1
        ? uncoveredRatio(
            Math.max(fx0, bx0 - TERRAIN_CONTINUATION_DISTANCE),
            bz1,
            bx0,
            Math.min(fz1, bz1 + TERRAIN_CONTINUATION_DISTANCE),
          )
        : 0,
    se:
      fx1 > bx1 && fz1 > bz1
        ? uncoveredRatio(
            bx1,
            bz1,
            Math.min(fx1, bx1 + TERRAIN_CONTINUATION_DISTANCE),
            Math.min(fz1, bz1 + TERRAIN_CONTINUATION_DISTANCE),
          )
        : 0,
  }
}

function subtractBox(
  cx0: number,
  cz0: number,
  cx1: number,
  cz1: number,
  ex0: number,
  ez0: number,
  ex1: number,
  ez1: number,
): Array<readonly [number, number, number, number]> {
  const ox0 = Math.max(cx0, ex0)
  const oz0 = Math.max(cz0, ez0)
  const ox1 = Math.min(cx1, ex1)
  const oz1 = Math.min(cz1, ez1)
  if (ox1 <= ox0 || oz1 <= oz0) return [[cx0, cz0, cx1, cz1]]
  const parts: Array<readonly [number, number, number, number]> = []
  if (cx0 < ox0) parts.push([cx0, cz0, ox0, cz1])
  if (ox1 < cx1) parts.push([ox1, cz0, cx1, cz1])
  if (cz0 < oz0) parts.push([ox0, cz0, ox1, oz0])
  if (oz1 < cz1) parts.push([ox0, oz1, ox1, cz1])
  return parts
}

const ZERO_CONTINUATION_MASK: ContinuationMask = {
  west: 0,
  east: 0,
  north: 0,
  south: 0,
  nw: 0,
  ne: 0,
  sw: 0,
  se: 0,
}

type CrossedGridScanContext = {
  field: TerrainField
  grid: TerrainField
  sampleAt: (c: number, r: number) => number
  gridMask: ContinuationMask
  exclude: readonly [number, number, number, number]
  checkTileCover: boolean
  breaks: readonly TerrainBreakNode[]
  breakAuthority: BreakAuthority | undefined
  tiles: Map<string, TileField>
  hasNumericBreak: (sides: TerrainBreakSide[]) => boolean
  ctxForSides: (sides: TerrainBreakSide[]) => number
  scanHalo?: (
    sx0: number,
    sz0: number,
    sx1: number,
    sz1: number,
    exclude?: readonly [number, number, number, number],
  ) => void
  acc: VerticalRange
}

function scanCrossedGridBounds({
  field,
  grid,
  sampleAt,
  gridMask,
  exclude,
  checkTileCover,
  breaks,
  breakAuthority,
  tiles,
  hasNumericBreak,
  ctxForSides,
  scanHalo,
  acc,
}: CrossedGridScanContext): void {
  const include = (value: number) => {
    if (value < acc.minY) acc.minY = value
    if (value > acc.maxY) acc.maxY = value
  }
  const gx0 = grid.origin[0]
  const gz0 = grid.origin[1]
  if (grid.cols < 2 || grid.rows < 2) {
    for (let r = 0; r < grid.rows; r += 1) {
      for (let c = 0; c < grid.cols; c += 1) {
        const px = gx0 + c * grid.spacing
        const pz = gz0 + r * grid.spacing
        if (checkTileCover && tileAt(tiles, px, pz)) continue
        try {
          include(heightAt(field, px, pz))
        } catch {
          // a region without same-side triangles refuses; ignore
        }
      }
    }
    scanHalo?.(gx0, gz0, exclude[2], exclude[3], exclude)
    return
  }
  const s = grid.spacing
  const maskActive = anyMaskActive(gridMask)
  const visitedInterior = new Uint8Array(grid.cols * grid.rows)
  const evalCleanCorner = (c: number, r: number, sides: TerrainBreakSide[]) => {
    const onWest = c === 0
    const onEast = c === grid.cols - 1
    const onNorth = r === 0
    const onSouth = r === grid.rows - 1
    const onBorder = onWest || onEast || onNorth || onSouth
    const cornerIdx = r * grid.cols + c
    if (!onBorder && visitedInterior[cornerIdx] === 1) return
    visitedInterior[cornerIdx] = 1
    const h = sampleAt(c, r)
    const px = gx0 + c * s
    const pz = gz0 + r * s
    if (
      !checkTileCover ||
      !tilesCoverExtent(
        tiles,
        Math.max(gx0, px - s),
        Math.max(gz0, pz - s),
        Math.min(exclude[2], px + s),
        Math.min(exclude[3], pz + s),
      )
    ) {
      include(h)
    }
    if (!onBorder || !maskActive) return
    const gx = onWest
      ? (h - sampleAt(1, r)) / s
      : onEast
        ? (h - sampleAt(grid.cols - 2, r)) / s
        : undefined
    const gz = onNorth
      ? (h - sampleAt(c, 1)) / s
      : onSouth
        ? (h - sampleAt(c, grid.rows - 2)) / s
        : undefined
    extendBorderVertex(
      h,
      gx,
      gz,
      onWest,
      onEast,
      onNorth,
      onSouth,
      ctxForSides(sides),
      gridMask,
      acc,
    )
  }

  for (let r = 0; r < grid.rows - 1; r += 1) {
    const z0 = gz0 + r * s
    const z1 = z0 + s
    for (let c = 0; c < grid.cols - 1; c += 1) {
      const x0 = gx0 + c * s
      const x1 = x0 + s
      if (checkTileCover && tilesCoverExtent(tiles, x0, z0, x1, z1)) continue
      if (!breaks.some((b) => boxCrossesTerrainBreak(b, x0, z0, x1, z1))) {
        const sides = breakSidesAt(breaks, (x0 + x1) / 2, (z0 + z1) / 2)
        if (hasNumericBreak(sides)) continue
        evalCleanCorner(c, r, sides)
        evalCleanCorner(c + 1, r, sides)
        evalCleanCorner(c, r + 1, sides)
        evalCleanCorner(c + 1, r + 1, sides)
        continue
      }

      for (const [px, pz] of [
        [x0, z0],
        [x1, z0],
        [x0, z1],
        [x1, z1],
      ] as const) {
        if (checkTileCover && tileAt(tiles, px, pz)) continue
        try {
          include(heightAt(field, px, pz))
        } catch {
          // a region without same-side triangles refuses; ignore
        }
      }

      const pts = cellBreakClipPoints(breaks, x0, z0, x1, z1)
      const regionMap = new Map<string, TerrainBreakSide[]>()
      const nudge = Math.min(1e-4, s * 0.01)
      const probePoint = (px: number, pz: number) => {
        const sides = breakSidesAt(breaks, px, pz)
        if (hasNumericBreak(sides)) return
        const key = sides.join(',')
        if (!regionMap.has(key)) regionMap.set(key, sides)
      }
      for (const [px, pz] of pts) {
        probePoint(px, pz)
        for (const dx of [-nudge, nudge]) {
          for (const dz of [-nudge, nudge]) {
            probePoint(Math.max(x0, Math.min(x1, px + dx)), Math.max(z0, Math.min(z1, pz + dz)))
          }
        }
      }
      for (const sides of regionMap.values()) {
        const accepts = (px: number, pz: number) =>
          breaks.every((b, index) => terrainBreakSideAt(b, px, pz) === sides[index])
        const regionPts = pts.filter(([px, pz]) => {
          if (accepts(px, pz)) return true
          for (const dx of [-nudge, nudge]) {
            for (const dz of [-nudge, nudge]) {
              const nx = Math.max(x0, Math.min(x1, px + dx))
              const nz = Math.max(z0, Math.min(z1, pz + dz))
              if (accepts(nx, nz)) return true
            }
          }
          return false
        })
        if (regionPts.length === 0 || !breakAuthority) continue
        const flags = regionFlags(breakAuthority, grid, sides, accepts)
        const range = isolatedCellPlaneRange(grid, flags, c, r, regionPts, sampleAt)
        if (range) {
          include(range[0])
          include(range[1])
        }
      }

      if (scanHalo && (c <= 1 || c >= grid.cols - 2 || r <= 1 || r >= grid.rows - 2)) {
        scanHalo(x0, z0, x1, z1, exclude)
      }
    }
  }
}

/**
 * Exact/guaranteed conservative vertical bounds for a `terrain-authority` / `preview` / `ramp-cut`
 * field without scanning millions of constant/uniform off-tile samples.
 * Returns `null` when a field was not produced by `terrain-authority`.
 */
export function terrainSafeVerticalRange(
  field: TerrainField,
  resolve: (target: TerrainField) => VerticalRange,
): VerticalRange | null {
  const spec = verticalRangeSpecs.get(field)
  if (!spec) return null

  if (spec.kind === 'union') {
    const a = resolve(spec.a)
    const b = resolve(spec.b)
    return { minY: Math.min(a.minY, b.minY), maxY: Math.max(a.maxY, b.maxY) }
  }

  if (spec.kind === 'preview') {
    const baseRange = resolve(spec.persisted)
    const acc: VerticalRange = { minY: baseRange.minY, maxY: baseRange.maxY }
    const { preview } = spec
    if (!spec.hasBreaks) {
      if (!preview.readHeightAt && preview.heights.length === preview.cols * preview.rows) {
        scanFieldHeights(preview, acc)
      } else {
        const previewRange = resolve(preview)
        if (previewRange.minY < acc.minY) acc.minY = previewRange.minY
        if (previewRange.maxY > acc.maxY) acc.maxY = previewRange.maxY
      }
      return acc
    }
    const previewAuthority = breakAuthorities.get(field)
    const breaks = previewAuthority?.breaks ?? field.terrainBreaks ?? []
    const px0 = preview.origin[0]
    const pz0 = preview.origin[1]
    const px1 = px0 + Math.max(0, preview.cols - 1) * preview.spacing
    const pz1 = pz0 + Math.max(0, preview.rows - 1) * preview.spacing
    const hasNumeric = (sides: TerrainBreakSide[]) =>
      breaks.some((boundary, index) => boundary[sides[index]!] !== 'ground')
    const crossed = breaks.some((b) => boxCrossesTerrainBreak(b, px0, pz0, px1, pz1))
    if (!crossed) {
      const sides = breakSidesAt(breaks, (px0 + px1) / 2, (pz0 + pz1) / 2)
      if (!hasNumeric(sides)) scanFieldHeights(preview, acc)
      return acc
    }
    const previewSample = (c: number, r: number) =>
      (preview.heights[r * preview.cols + c] ?? 0) * preview.step
    scanCrossedGridBounds({
      field,
      grid: preview,
      sampleAt: previewSample,
      gridMask: ZERO_CONTINUATION_MASK,
      exclude: [px0, pz0, px1, pz1],
      checkTileCover: false,
      breaks,
      breakAuthority: previewAuthority,
      tiles: new Map(),
      hasNumericBreak: hasNumeric,
      ctxForSides: () => TERRAIN_CONTEXT_HEIGHT,
      acc,
    })
    return acc
  }

  const { base, tiles, breaks, contextHeight, breakAuthority } = spec
  const acc: VerticalRange = { minY: Number.POSITIVE_INFINITY, maxY: Number.NEGATIVE_INFINITY }
  const include = (value: number) => {
    if (value < acc.minY) acc.minY = value
    if (value > acc.maxY) acc.maxY = value
  }
  for (const boundary of breaks) {
    for (const sideVal of [boundary.left, boundary.right]) {
      if (typeof sideVal === 'number') include(sideVal)
      else if (Array.isArray(sideVal)) for (const value of sideVal) include(value)
    }
  }
  const hasGroundSide =
    breaks.length === 0 || breaks.some((b) => b.left === 'ground' || b.right === 'ground')
  if (!hasGroundSide) {
    return Number.isFinite(acc.minY) && Number.isFinite(acc.maxY) ? acc : { minY: 0, maxY: 0 }
  }

  const [fx0, fz0, fx1, fz1] = spec.extent
  const clampMaxX = Number.isFinite(fx1) ? fx1 : Number.POSITIVE_INFINITY
  const clampMaxZ = Number.isFinite(fz1) ? fz1 : Number.POSITIVE_INFINITY

  const hasNumericBreak = (sides: TerrainBreakSide[]) =>
    breaks.some((boundary, index) => boundary[sides[index]!] !== 'ground')
  const ctxForSides = (sides: TerrainBreakSide[]) => {
    if (breaks.length === 0) return contextHeight
    if (!base || !breakAuthority) return TERRAIN_CONTEXT_HEIGHT
    return regionContext(breakAuthority, sides, (px, pz) =>
      breaks.every((boundary, index) => terrainBreakSideAt(boundary, px, pz) === sides[index]),
    )
  }

  const visitedHaloCells = new Set<string>()
  const evalHaloBox = (ux0: number, uz0: number, ux1: number, uz1: number) => {
    scanFieldBox(field, ux0, uz0, ux1, uz1, acc)
    if (breaks.length === 0 || !breaks.some((b) => boxCrossesTerrainBreak(b, ux0, uz0, ux1, uz1)))
      return
    const pts = cellBreakClipPoints(breaks, ux0, uz0, ux1, uz1)
    const readInRegion = field.readHeightInRegion
    if (!readInRegion) return
    const nudge = Math.min(1e-4, Math.max(1e-6, Math.min(ux1 - ux0, uz1 - uz0) * 0.01))
    for (const [px, pz] of pts) {
      for (const dx of [0, -nudge, nudge]) {
        for (const dz of [0, -nudge, nudge]) {
          const qx = Math.max(ux0, Math.min(ux1, px + dx))
          const qz = Math.max(uz0, Math.min(uz1, pz + dz))
          if (hasNumericBreak(breakSidesAt(breaks, qx, qz))) continue
          try {
            include(readInRegion(qx, qz, px, pz))
          } catch {
            // a side with no source triangles refuses; ignore
          }
        }
      }
    }
  }

  const scanHalo = (
    sx0: number,
    sz0: number,
    sx1: number,
    sz1: number,
    exclude?: readonly [number, number, number, number],
  ) => {
    const bx0 = Math.max(fx0, sx0 - TERRAIN_CONTINUATION_DISTANCE)
    const bz0 = Math.max(fz0, sz0 - TERRAIN_CONTINUATION_DISTANCE)
    const bx1 = Math.min(clampMaxX, sx1 + TERRAIN_CONTINUATION_DISTANCE)
    const bz1 = Math.min(clampMaxZ, sz1 + TERRAIN_CONTINUATION_DISTANCE)
    if (bx1 < bx0 || bz1 < bz0) return
    const regions = exclude
      ? subtractBox(bx0, bz0, bx1, bz1, exclude[0], exclude[1], exclude[2], exclude[3])
      : ([[bx0, bz0, bx1, bz1]] as const)
    for (const [rx0, rz0, rx1, rz1] of regions) {
      const hx0 = Math.floor(rx0 / TERRAIN_TILE_SIZE)
      const hx1 = Math.floor(rx1 / TERRAIN_TILE_SIZE)
      const hz0 = Math.floor(rz0 / TERRAIN_TILE_SIZE)
      const hz1 = Math.floor(rz1 / TERRAIN_TILE_SIZE)
      if (
        !Number.isSafeInteger(hx0) ||
        !Number.isSafeInteger(hx1) ||
        !Number.isSafeInteger(hz0) ||
        !Number.isSafeInteger(hz1)
      ) {
        continue
      }
      const nx = hx1 - hx0
      const nz = hz1 - hz0
      if ((nx + 1) * (nz + 1) > 4096) {
        const clipPts = cellBreakClipPoints(breaks, rx0, rz0, rx1, rz1)
        for (const [px, pz] of clipPts) {
          evalHaloBox(
            Math.max(rx0, px - TERRAIN_CONTINUATION_DISTANCE),
            Math.max(rz0, pz - TERRAIN_CONTINUATION_DISTANCE),
            Math.min(rx1, px + TERRAIN_CONTINUATION_DISTANCE),
            Math.min(rz1, pz + TERRAIN_CONTINUATION_DISTANCE),
          )
        }
        continue
      }
      for (let dz = 0; dz <= nz; dz += 1) {
        const iz = hz0 + dz
        for (let dx = 0; dx <= nx; dx += 1) {
          const ix = hx0 + dx
          const key = `${ix},${iz}`
          if (tiles.has(key) || visitedHaloCells.has(key)) continue
          visitedHaloCells.add(key)
          const fullX0 = Math.max(fx0, ix * TERRAIN_TILE_SIZE)
          const fullZ0 = Math.max(fz0, iz * TERRAIN_TILE_SIZE)
          const fullX1 = Math.min(clampMaxX, (ix + 1) * TERRAIN_TILE_SIZE)
          const fullZ1 = Math.min(clampMaxZ, (iz + 1) * TERRAIN_TILE_SIZE)
          if (fullX1 < fullX0 || fullZ1 < fullZ0) continue
          const baseBoxes = base
            ? subtractBox(
                fullX0,
                fullZ0,
                fullX1,
                fullZ1,
                base.origin[0],
                base.origin[1],
                base.origin[0] + Math.max(0, base.cols - 1) * base.spacing,
                base.origin[1] + Math.max(0, base.rows - 1) * base.spacing,
              )
            : ([[fullX0, fullZ0, fullX1, fullZ1]] as const)
          for (const [cx0, cz0, cx1, cz1] of baseBoxes) {
            if (cx1 < cx0 || cz1 < cz0) continue
            if (
              breaks.length > 0 &&
              !breaks.some((b) => boxCrossesTerrainBreak(b, cx0, cz0, cx1, cz1))
            ) {
              const sides = breakSidesAt(breaks, (cx0 + cx1) / 2, (cz0 + cz1) / 2)
              if (hasNumericBreak(sides)) continue
            }
            evalHaloBox(cx0, cz0, cx1, cz1)
          }
        }
      }
    }
  }

  for (const tile of tiles.values()) {
    const tx0 = tile.field.origin[0]
    const tz0 = tile.field.origin[1]
    const tx1 = tx0 + Math.max(0, tile.field.cols - 1) * tile.field.spacing
    const tz1 = tz0 + Math.max(0, tile.field.rows - 1) * tile.field.spacing
    const mask = tileContinuationMask(tile, tiles, base, fx0, fz0, fx1, fz1)
    const crossed =
      breaks.length > 0 && breaks.some((b) => boxCrossesTerrainBreak(b, tx0, tz0, tx1, tz1))
    if (crossed) {
      scanCrossedGridBounds({
        field,
        grid: tile.field,
        sampleAt: (c, r) => tileSample(tiles, tile, c, r),
        gridMask: mask,
        exclude: [tx0, tz0, tx1, tz1],
        checkTileCover: false,
        breaks,
        breakAuthority,
        tiles,
        hasNumericBreak,
        ctxForSides,
        scanHalo,
        acc,
      })
      continue
    }
    const sides = breaks.length > 0 ? breakSidesAt(breaks, (tx0 + tx1) / 2, (tz0 + tz1) / 2) : []
    if (breaks.length > 0 && hasNumericBreak(sides)) continue
    scanFieldHeights(tile.field, acc)
    if (anyMaskActive(mask)) {
      extendAnalyticalContinuation(
        tile.field,
        (c, r) => tileSample(tiles, tile, c, r),
        ctxForSides(sides),
        mask,
        acc,
      )
    }
  }

  let baseCoversField = false
  if (base) {
    const bx0 = base.origin[0]
    const bz0 = base.origin[1]
    const bx1 = bx0 + Math.max(0, base.cols - 1) * base.spacing
    const bz1 = bz0 + Math.max(0, base.rows - 1) * base.spacing
    baseCoversField = fx0 >= bx0 && fx1 <= bx1 && fz0 >= bz0 && fz1 <= bz1
    const baseMask = baseContinuationMask(base, tiles, fx0, fz0, fx1, fz1)
    const baseCoveredByTiles = tilesCoverExtent(tiles, bx0, bz0, bx1, bz1)
    const crossed =
      breaks.length > 0 && breaks.some((b) => boxCrossesTerrainBreak(b, bx0, bz0, bx1, bz1))
    const baseSample = (c: number, r: number) => (base.heights[r * base.cols + c] ?? 0) * base.step
    if (baseCoveredByTiles) {
      if (anyMaskActive(baseMask)) {
        if (!crossed) {
          const sides =
            breaks.length > 0 ? breakSidesAt(breaks, (bx0 + bx1) / 2, (bz0 + bz1) / 2) : []
          if (!(breaks.length > 0 && hasNumericBreak(sides))) {
            extendAnalyticalContinuation(base, baseSample, ctxForSides(sides), baseMask, acc)
          }
        } else if (base.cols >= 1 && base.rows >= 1) {
          const s = base.spacing
          const hasWestCorner = baseMask.nw > 0 || baseMask.sw > 0
          const hasEastCorner = baseMask.ne > 0 || baseMask.se > 0
          const hasNorthCorner = baseMask.nw > 0 || baseMask.ne > 0
          const hasSouthCorner = baseMask.sw > 0 || baseMask.se > 0
          for (let r = 0; r < base.rows; r += 1) {
            for (let c = 0; c < base.cols; c += 1) {
              const onWest = c === 0
              const onEast = c === base.cols - 1
              const onNorth = r === 0
              const onSouth = r === base.rows - 1
              if (!(onWest || onEast || onNorth || onSouth)) {
                c = base.cols - 2
                continue
              }
              const needEdge =
                (onWest && baseMask.west > 0) ||
                (onEast && baseMask.east > 0) ||
                (onNorth && baseMask.north > 0) ||
                (onSouth && baseMask.south > 0)
              const needCorner =
                (onWest && onNorth && baseMask.nw > 0) ||
                (onEast && onNorth && baseMask.ne > 0) ||
                (onWest && onSouth && baseMask.sw > 0) ||
                (onEast && onSouth && baseMask.se > 0)
              if (!(needEdge || needCorner)) continue
              const sides = breakSidesAt(breaks, bx0 + c * s, bz0 + r * s)
              if (hasNumericBreak(sides)) continue
              const h = baseSample(c, r)
              const gx =
                base.cols < 2
                  ? 0
                  : onWest && (baseMask.west > 0 || hasWestCorner)
                    ? (h - baseSample(1, r)) / s
                    : onEast && (baseMask.east > 0 || hasEastCorner)
                      ? (h - baseSample(base.cols - 2, r)) / s
                      : undefined
              const gz =
                base.rows < 2
                  ? 0
                  : onNorth && (baseMask.north > 0 || hasNorthCorner)
                    ? (h - baseSample(c, 1)) / s
                    : onSouth && (baseMask.south > 0 || hasSouthCorner)
                      ? (h - baseSample(c, base.rows - 2)) / s
                      : undefined
              extendBorderVertex(
                h,
                gx,
                gz,
                onWest,
                onEast,
                onNorth,
                onSouth,
                ctxForSides(sides),
                baseMask,
                acc,
              )
            }
          }
        }
      }
    } else if (!crossed) {
      const sides = breaks.length > 0 ? breakSidesAt(breaks, (bx0 + bx1) / 2, (bz0 + bz1) / 2) : []
      if (!(breaks.length > 0 && hasNumericBreak(sides))) {
        if (tiles.size === 0) {
          scanFieldHeights(base, acc)
        } else {
          const s = base.spacing
          for (let r = 0; r < base.rows; r += 1) {
            const pz = bz0 + r * s
            for (let c = 0; c < base.cols; c += 1) {
              const px = bx0 + c * s
              if (
                tilesCoverExtent(
                  tiles,
                  Math.max(bx0, px - s),
                  Math.max(bz0, pz - s),
                  Math.min(bx1, px + s),
                  Math.min(bz1, pz + s),
                )
              )
                continue
              include(baseSample(c, r))
            }
          }
        }
        if (anyMaskActive(baseMask)) {
          extendAnalyticalContinuation(base, baseSample, ctxForSides(sides), baseMask, acc)
        }
      }
    } else {
      scanCrossedGridBounds({
        field,
        grid: base,
        sampleAt: baseSample,
        gridMask: baseMask,
        exclude: [bx0, bz0, bx1, bz1],
        checkTileCover: tiles.size > 0,
        breaks,
        breakAuthority,
        tiles,
        hasNumericBreak,
        ctxForSides,
        scanHalo,
        acc,
      })
    }
  }

  if (!base && tiles.size === 0) {
    include(contextHeight)
    if (breaks.length > 0) include(TERRAIN_CONTEXT_HEIGHT)
  } else if (!baseCoversField) {
    for (const [cx, cz] of [
      [fx0, fz0],
      [fx1, fz0],
      [fx0, fz1],
      [fx1, fz1],
    ] as const) {
      if (!(Number.isFinite(cx) && Number.isFinite(cz))) continue
      if (tileAt(tiles, cx, cz)) continue
      if (base && borderOf(base, cx, cz).distance < TERRAIN_CONTINUATION_DISTANCE) continue
      if (
        nearContinuationFields(tiles, base, cx, cz, (sourceField, border) => ({
          field: sourceField,
          border,
          read: () => 0,
        })).length > 0
      ) {
        continue
      }
      if (breaks.length === 0) {
        include(contextHeight)
      } else {
        const sides = breakSidesAt(breaks, cx, cz)
        if (!hasNumericBreak(sides)) include(ctxForSides(sides))
      }
    }
  }

  return Number.isFinite(acc.minY) && Number.isFinite(acc.maxY) ? acc : { minY: 0, maxY: 0 }
}
