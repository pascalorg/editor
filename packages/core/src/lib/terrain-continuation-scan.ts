import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import type { BreakAuthority, VerticalRange } from './terrain-authority'
import type { TerrainBreakSide } from './terrain-break-line'
import { isolatedCellPlaneRange } from './terrain-break-planes'
import { breakSidesAt, regionFlags } from './terrain-break-regions'
import { boxCrossesTerrainBreak, cellBreakClipPoints, terrainBreakSideAt } from './terrain-breaks'
import { TERRAIN_CONTINUATION_DISTANCE, type TileField, tileAt } from './terrain-continuation'
import { tilesCoverExtent } from './terrain-continuation-mask'
import { heightAt, heightAtSample, type TerrainField } from './terrain-field'
import { quadrantSlope } from './terrain-height-bounds'

export type ContinuationMask = {
  west: number
  east: number
  north: number
  south: number
  nw: number
  ne: number
  sw: number
  se: number
}

export function extendBorderVertex(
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

export function anyMaskActive(mask: ContinuationMask): boolean {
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

export function extendAnalyticalContinuation(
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

export function scanFieldHeights(field: TerrainField, acc: VerticalRange): void {
  const { heights, step } = field
  for (let i = 0; i < heights.length; i += 1) {
    const h = (heights[i] ?? 0) * step
    if (h < acc.minY) acc.minY = h
    if (h > acc.maxY) acc.maxY = h
  }
}

export function scanFieldBox(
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

export function scanCrossedGridBounds({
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
