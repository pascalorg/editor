import {
  TERRAIN_CONTEXT_HEIGHT,
  TERRAIN_CONTINUATION_DISTANCE,
  type TileField,
} from './terrain-continuation'
import { DEFAULT_TERRAIN_SPACING, type TerrainField } from './terrain-field'
import type { TerrainSite } from './terrain-tiles'

export function boundsSources(
  tiles: Map<string, TileField>,
  base: TerrainField | null,
): BoundsSource[] {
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

export function unionExtent(site: TerrainSite, fields: TerrainField[]) {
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

export function authorityHeightBounds(fields: TerrainField[]): readonly [number, number] {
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
export function quadrantSlope(gx: number, gz: number): [number, number] {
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
export function tightHeightBounds(
  sources: BoundsSource[],
  contextHeight: number,
): [number, number] {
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
