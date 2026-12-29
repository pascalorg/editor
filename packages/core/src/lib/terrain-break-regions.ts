import { refuse } from '../agent-tools/refusal'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import type { BreakAuthority } from './terrain-authority'
import {
  type TerrainBreakSide,
  terrainBreakIsClosed,
  terrainBreakIsStraightOpen,
} from './terrain-break-line'
import {
  hasIsolatedTerrainPlaneFlagged,
  isolatedTriangleFlags,
  readIsolatedTerrainPlaneFlagged,
} from './terrain-break-planes'
import {
  boxCrossesTerrainBreak,
  clipSegmentToBox,
  evaluateNumericBreakSide,
  terrainBreakSideAt,
} from './terrain-breaks'
import {
  borderOf,
  type ContinuationCandidate,
  continuation,
  nearContinuationFields,
  TERRAIN_CONTINUATION_DISTANCE,
  type TileField,
  tileAt,
  tileSample,
} from './terrain-continuation'
import type { TerrainField } from './terrain-field'

export function breakSidesAt(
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

export function regionContext(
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

export function regionFlags(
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

export function regionHeight(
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

export function breakSideHeight(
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

export function probeBreakBounds(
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
