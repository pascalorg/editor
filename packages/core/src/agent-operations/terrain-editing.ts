import type { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import { terrainBreaksOf } from '../lib/terrain-break-query'
import { terrainBreakSideAt } from '../lib/terrain-breaks'
import { DEFAULT_TERRAIN_SPACING, sampleRangeOver, type TerrainField } from '../lib/terrain-field'
import { planTerrainTileChanges } from '../lib/terrain-tile-changes'
import { terrainEditField } from '../lib/terrain-tile-write'
import type { SiteNode } from '../schema'
import { distance2D, pointInPolygon, polygonBounds, type Vec2 } from '../services/plan-geometry'
import useLiveTerrain from '../store/use-live-terrain'
import { footprintOf, MAX_EDGE_TESTS, MAX_EDIT_SAMPLES, pointOf, polygonEdges } from './terrain'
import type { shapeInput } from './terrain-sculpt'
import type { SceneChanges, SceneNodes } from './types'

export type ShapingArea =
  | { kind: 'polygon'; polygon: Vec2[] }
  | { kind: 'circle'; center: Vec2; radiusM: number }

export type FieldSample = { index: number; point: Vec2 }

function pointToSegmentDistance(point: Vec2, from: Vec2, to: Vec2): number {
  const dx = to[0] - from[0]
  const dz = to[1] - from[1]
  const lengthSq = dx * dx + dz * dz
  const t =
    lengthSq === 0
      ? 0
      : Math.max(0, Math.min(1, ((point[0] - from[0]) * dx + (point[1] - from[1]) * dz) / lengthSq))
  return distance2D(point, [from[0] + dx * t, from[1] + dz * t])
}

export function distanceToPolygonEdge(point: Vec2, polygon: Vec2[]): number {
  return Math.min(
    ...polygonEdges(polygon).map(([from, to]) => pointToSegmentDistance(point, from, to)),
  )
}

export function areaBounds(area: ShapingArea) {
  if (area.kind === 'polygon') return polygonBounds(area.polygon)
  const [x, z] = area.center
  return {
    minX: x - area.radiusM,
    maxX: x + area.radiusM,
    minZ: z - area.radiusM,
    maxZ: z + area.radiusM,
  }
}

export function insideArea(area: ShapingArea, point: Vec2): boolean {
  return area.kind === 'polygon'
    ? pointInPolygon(point, area.polygon)
    : distance2D(point, area.center) <= area.radiusM
}

/** How far inside the area boundary a point sits; negative outside it. */
export function depthInsideArea(area: ShapingArea, point: Vec2): number {
  if (area.kind === 'circle') return area.radiusM - distance2D(point, area.center)
  const edge = distanceToPolygonEdge(point, area.polygon)
  return pointInPolygon(point, area.polygon, false) ? edge : -edge
}

export function shapingAreaOf(area: z.infer<typeof shapeInput>['area']): ShapingArea {
  if (Array.isArray(area)) return { kind: 'polygon', polygon: footprintOf(area) }
  if (!Number.isFinite(area.radiusM) || area.radiusM <= 0)
    refuse('invalid_input', 'A circle area needs a positive finite radiusM.')
  return { kind: 'circle', center: pointOf([area.x, area.z]), radiusM: area.radiusM }
}

export function propertyOf(site: SiteNode): Vec2[] {
  return footprintOf(site.polygon.points)
}

/** A crossing through both segments' interiors. Touching at a corner or
 * running along the boundary is not a crossing: a pad may share the
 * property line. (`segmentsIntersect` counts touching, which is what a
 * self-intersection check wants and a containment check does not.) */
function edgesCrossProperly(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const cross = (o: Vec2, p: Vec2, q: Vec2) =>
    (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0])
  const abC = cross(a, b, c)
  const abD = cross(a, b, d)
  const cdA = cross(c, d, a)
  const cdB = cross(c, d, b)
  return abC * abD < 0 && cdA * cdB < 0
}

/**
 * The whole area must sit on the property: vertices inside is not enough on a
 * non-convex lot, so edges may not cross the boundary and no boundary corner
 * may poke into the area either.
 */
export function requireInsideProperty(area: ShapingArea, property: Vec2[]): void {
  const outside = () =>
    refuse('outside_property', 'The area reaches outside the site polygon; nothing was written.')
  if (area.kind === 'circle') {
    if (!pointInPolygon(area.center, property)) outside()
    if (distanceToPolygonEdge(area.center, property) < area.radiusM - 1e-9) outside()
    return
  }
  if (!area.polygon.every((point) => pointInPolygon(point, property))) outside()
  for (const [from, to] of polygonEdges(area.polygon)) {
    const midpoint: Vec2 = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]
    if (!pointInPolygon(midpoint, property)) outside()
    for (const [edgeFrom, edgeTo] of polygonEdges(property))
      if (edgesCrossProperly(from, to, edgeFrom, edgeTo)) outside()
  }
  if (property.some((point) => pointInPolygon(point, area.polygon, false))) outside()
}

export function fieldSamplesIn(
  field: TerrainField,
  bounds: { minX: number; minZ: number; maxX: number; maxZ: number },
): FieldSample[] {
  const range = sampleRangeOver(field, bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ)
  if (!range) return []
  const samples: FieldSample[] = []
  for (let row = range.row0; row <= range.row1; row++)
    for (let col = range.col0; col <= range.col1; col++)
      samples.push({
        index: row * field.cols + col,
        point: [field.origin[0] + col * field.spacing, field.origin[1] + row * field.spacing],
      })
  return samples
}

export const metresOf = (field: TerrainField, quantized: number) => quantized * field.step

/** Report numeric terrain breaks that override changed base-tile samples so edits never silently disappear. */
function maskedTerrainBreaksOf(
  site: SiteNode,
  nodes: SceneNodes,
  before: TerrainField,
  heights: Int16Array,
): Array<{ breakId: string; side: 'left' | 'right'; maskedSamples: number }> {
  const breaks = terrainBreaksOf(site, nodes)
  if (!breaks.length) return []
  const counts = new Map<
    string,
    { breakId: string; side: 'left' | 'right'; maskedSamples: number }
  >()
  for (let i = 0; i < heights.length; i++) {
    if (heights[i] === before.heights[i]) continue
    const col = i % before.cols
    const row = Math.floor(i / before.cols)
    const x = before.origin[0] + col * before.spacing
    const z = before.origin[1] + row * before.spacing
    for (let b = breaks.length - 1; b >= 0; b--) {
      const edge = breaks[b]!
      const side = terrainBreakSideAt(edge, x, z)
      if (edge[side] !== 'ground') {
        const key = `${edge.id}:${side}`
        const hit = counts.get(key)
        if (hit) hit.maskedSamples++
        else counts.set(key, { breakId: edge.id, side, maskedSamples: 1 })
        break
      }
    }
  }
  return [...counts.values()]
}

/** Persist only changed tiles, leaving the legacy ground byte-for-byte intact. */
export function terrainWriteOutcome(
  site: SiteNode,
  nodes: SceneNodes,
  before: TerrainField,
  heights: Int16Array,
  result: Record<string, unknown>,
  extra?: Pick<SceneChanges, 'create' | 'delete'>,
) {
  const tiles = planTerrainTileChanges(site, nodes, before, { ...before, heights })
  if (
    !tiles.create?.length &&
    !tiles.update?.length &&
    !extra?.create?.length &&
    !extra?.delete?.length
  )
    refuse('no_change', 'No terrain sample would move; nothing was written.')
  const maskedByBreaks = maskedTerrainBreaksOf(site, nodes, before, heights)
  useLiveTerrain.getState().end(site.id)
  const changes: SceneChanges = {
    ...tiles,
    create: [...(tiles.create ?? []), ...(extra?.create ?? [])],
    ...(extra?.delete?.length ? { delete: extra.delete } : {}),
  }
  const enrichedResult = maskedByBreaks.length
    ? {
        ...result,
        maskedByBreaks,
        warning:
          `Numeric terrain break(s) (${maskedByBreaks.map((m) => `${m.breakId} [${m.side}]`).join(', ')}) override ` +
          `${maskedByBreaks.reduce((s, m) => s + m.maskedSamples, 0)} changed base-tile sample(s): ` +
          'the visible surface under a numeric break will not move until you edit or delete that terrain break.',
      }
    : result
  return { result: enrichedResult, changes }
}

export function editingField(
  site: SiteNode,
  nodes: SceneNodes,
  area: ShapingArea,
  haloM = 0,
): TerrainField {
  const bounds = areaBounds(area)
  const rect = {
    minX: bounds.minX - haloM,
    minZ: bounds.minZ - haloM,
    maxX: bounds.maxX + haloM,
    maxZ: bounds.maxZ + haloM,
  }
  requireLatticeBudget(rect, area.kind === 'polygon' ? area.polygon.length : 1)
  return terrainEditField(site, nodes, rect)
}

export function requireLatticeBudget(rect: ReturnType<typeof areaBounds>, corners: number): void {
  const count =
    (Math.ceil((rect.maxX - rect.minX) / DEFAULT_TERRAIN_SPACING) + 2) *
    (Math.ceil((rect.maxZ - rect.minZ) / DEFAULT_TERRAIN_SPACING) + 2)
  if (!Number.isFinite(count) || count > MAX_EDIT_SAMPLES)
    refuse(
      'sampling_limit',
      `The edit exceeds ${MAX_EDIT_SAMPLES} terrain samples; use a smaller area.`,
    )
  requireEdgeTests(corners, count, MAX_EDGE_TESTS)
}

export function requireEdgeTests(corners: number, samples: number, limit: number): void {
  if (corners * samples > limit)
    refuse(
      'sampling_limit',
      `An area of ${corners} corners over this extent takes more than ${limit.toLocaleString('en-US')} edge tests; use fewer corners or a smaller area.`,
    )
}
