import { isImmutableNodeRecord } from '../runtime/node-queries'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { TERRAIN_TILE_SIZE } from '../schema/nodes/terrain-tile'
import type { TerrainBreakSide } from './terrain-break-line'
import { terrainBreaksOf } from './terrain-break-query'
import {
  breakSideHeight,
  breakSidesAt,
  probeBreakBounds,
  regionHeight,
} from './terrain-break-regions'
import {
  borderOf,
  continuation,
  continuedHeight,
  nearContinuationFields,
  TERRAIN_CONTEXT_HEIGHT,
  TERRAIN_CONTINUATION_DISTANCE,
  type TileField,
  terrainContextHeightOf,
  tileAt,
  tileHeight,
} from './terrain-continuation'
import {
  DEFAULT_TERRAIN_SPACING,
  DEFAULT_TERRAIN_STEP,
  heightAt,
  type TerrainField,
} from './terrain-field'
import {
  authorityHeightBounds,
  boundsSources,
  tightHeightBounds,
  unionExtent,
} from './terrain-height-bounds'
import {
  type GradedSample,
  gradedSamplesOf,
  insideRampCut,
  type RampCut,
  rampCutOf,
  rampsGradingOf,
} from './terrain-ramp-cut'
import { type TerrainNodes, type TerrainSite, terrainTilesOf, tileFieldOf } from './terrain-tiles'

export type BreakAuthority = {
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
export const breakAuthorities = new WeakMap<TerrainField, BreakAuthority>()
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

export const verticalRangeSpecs = new WeakMap<TerrainField, VerticalRangeSpec>()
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
