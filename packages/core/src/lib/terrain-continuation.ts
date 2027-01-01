import { TERRAIN_TILE_SIZE } from '../schema/nodes/terrain-tile'
import { heightAtSample, type TerrainField } from './terrain-field'

/** Border value and outward slope decay to the source-derived context plane at 64m. */
export const TERRAIN_CONTINUATION_DISTANCE = 64
export const CONTINUATION_TILE_RADIUS = Math.ceil(TERRAIN_CONTINUATION_DISTANCE / TERRAIN_TILE_SIZE)
/** Flat sites and tile-only sites have no legacy relief from which to infer context. */
export const TERRAIN_CONTEXT_HEIGHT = 0

/** Frozen legacy minimum, capped at datum; tile edits and lot resizing never move it. */
export function terrainContextHeightOf(base: TerrainField | null): number {
  if (base?.contextHeight !== undefined) return base.contextHeight
  let minimum = TERRAIN_CONTEXT_HEIGHT
  if (base) for (const sample of base.heights) minimum = Math.min(minimum, sample * base.step)
  return minimum
}

export type TileField = { ix: number; iz: number; field: TerrainField }
type Border = { x: number; z: number; distance: number }

const TILE_GRID_OFFSET = 0x100000
const TILE_GRID_SPAN = 0x200000
const tileGrids = new WeakMap<Map<string, TileField>, Map<number, TileField>>()

export function tileGridOf(tiles: Map<string, TileField>): Map<number, TileField> {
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

export function tileInGrid(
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

export function borderOf(field: TerrainField, x: number, z: number): Border {
  const bx = Math.max(
    field.origin[0],
    Math.min(x, field.origin[0] + (field.cols - 1) * field.spacing),
  )
  const bz = Math.max(
    field.origin[1],
    Math.min(z, field.origin[1] + (field.rows - 1) * field.spacing),
  )
  const dx = x - bx
  const dz = z - bz
  // Strict IEEE-754 sqrt avoids libm hypot() 1-ULP drift across macOS arm64 and Linux x86_64.
  const distance =
    Math.abs(dx) < 1e150 && Math.abs(dz) < 1e150 ? Math.sqrt(dx * dx + dz * dz) : Math.hypot(dx, dz)
  return { x: bx, z: bz, distance }
}

export function tileAt(tiles: Map<string, TileField>, x: number, z: number): TileField | undefined {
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

export function tileSample(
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

/** Interpolated in the steps the samples are stored in, as far as they are whole, and scaled once. */
function diagonalHeight(step: number, h10: number, h01: number, tc: number, tr: number): number {
  const ends = [Math.round(h10 / step), Math.round(h01 / step)] as const
  return ends[0] * step === h10 && ends[1] * step === h01
    ? (ends[0] * tc + ends[1] * tr) * step
    : h10 * tc + h01 * tr
}

/** What the fractions of a place on the diagonal may sum to beside 1, a place being read in metres. */
const diagonalRounding = ({ origin, spacing }: TerrainField, x: number, z: number) =>
  (8 * Number.EPSILON * (Math.abs(x) + Math.abs(z) + Math.abs(origin[0]) + Math.abs(origin[1]))) /
  spacing

export function tileHeight(
  tiles: Map<string, TileField>,
  tile: TileField,
  x: number,
  z: number,
): number {
  const field = tile.field
  const u = Math.max(0, Math.min(field.cols - 1, (x - field.origin[0]) / field.spacing))
  const v = Math.max(0, Math.min(field.rows - 1, (z - field.origin[1]) / field.spacing))
  const col = Math.min(field.cols - 2, Math.floor(u))
  const row = Math.min(field.rows - 2, Math.floor(v))
  const tc = u - col
  const tr = v - row
  const h10 = tileSample(tiles, tile, col + 1, row)
  const h01 = tileSample(tiles, tile, col, row + 1)
  // The edge the cell is split along is its two ends' alone, as in `heightAtGrid`: read through a
  // third corner, a crest of no height is a rounding off 0, and a ray along it passes it by. At any
  // other height the ray allows for that rounding, which is relative to the height.
  if (tc + tr === 1) return diagonalHeight(field.step, h10, h01, tc, tr)
  if (h10 === 0 && h01 === 0 && Math.abs(tc + tr - 1) <= diagonalRounding(field, x, z)) return 0
  const h00 = tileSample(tiles, tile, col, row)
  const h11 = tileSample(tiles, tile, col + 1, row + 1)
  return tc + tr <= 1
    ? h00 + (h10 - h00) * tc + (h01 - h00) * tr
    : h11 + (h01 - h11) * (1 - tc) + (h10 - h11) * (1 - tr)
}

export function continuedHeight(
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

export type ContinuationCandidate = {
  field: TerrainField
  border: Border
  read: (x: number, z: number) => number
}

export function nearContinuationFields(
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

export function continuation(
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
    const factor =
      (1 - border.distance / TERRAIN_CONTINUATION_DISTANCE) * (nearestDistance / border.distance)
    const weight = factor * factor
    weighted += continuedHeight(field, read, x, z, border, contextHeight) * weight
    weightSum += weight
  }
  return weightSum > 0 ? weighted / weightSum : contextHeight
}
