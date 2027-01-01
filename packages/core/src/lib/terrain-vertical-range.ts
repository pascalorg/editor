import { TERRAIN_TILE_SIZE } from '../schema/nodes/terrain-tile'
import { breakAuthorities, type VerticalRange, verticalRangeSpecs } from './terrain-authority'
import type { TerrainBreakSide } from './terrain-break-line'
import { breakSidesAt, regionContext } from './terrain-break-regions'
import { boxCrossesTerrainBreak, cellBreakClipPoints, terrainBreakSideAt } from './terrain-breaks'
import {
  borderOf,
  nearContinuationFields,
  TERRAIN_CONTEXT_HEIGHT,
  TERRAIN_CONTINUATION_DISTANCE,
  tileAt,
  tileSample,
} from './terrain-continuation'
import {
  baseContinuationMask,
  subtractBox,
  tileContinuationMask,
  tilesCoverExtent,
  ZERO_CONTINUATION_MASK,
} from './terrain-continuation-mask'
import {
  anyMaskActive,
  extendAnalyticalContinuation,
  extendBorderVertex,
  scanCrossedGridBounds,
  scanFieldBox,
  scanFieldHeights,
} from './terrain-continuation-scan'
import type { TerrainField } from './terrain-field'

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
