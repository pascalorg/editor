import { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import {
  readSiteTerrainTool,
  readTerrainContoursTool,
  sampleTerrainLineTool,
} from '../agent-tools/terrain'
import { segmentsIntersect } from '../lib/polygon-relations'
import { terrainBreakFacts } from '../lib/terrain-break-observed'
import { terrainBreaksOf } from '../lib/terrain-break-query'
import { terrainContours } from '../lib/terrain-contours'
import {
  createTerrainField,
  DEFAULT_TERRAIN_SPACING,
  heightAt,
  normalAt,
  slopeAt,
  type TerrainField,
} from '../lib/terrain-field'
import { persistedTerrainFieldOf } from '../lib/terrain-source-persisted'
import { queryNodes } from '../runtime/node-queries'
import type { SiteNode } from '../schema'
import {
  distance2D,
  pointInPolygon,
  polygonArea,
  polygonBounds,
  type Vec2,
} from '../services/plan-geometry'
import type { AgentOperation, SceneNodes } from './types'

const MAX_SAMPLES = 20_000
export const MAX_EDIT_SAMPLES = 2_000_000
/** Each sample is tested against every edge of a polygon: the product is bounded too. */
export const MAX_EDGE_TESTS = 20_000_000
/** A grading tests its samples against every pad at once. */
export const MAX_PAD_EDGE_TESTS = 100_000_000
const MAX_CONTOUR_VISITS = 2_000_000
const readInput = z.strictObject(readSiteTerrainTool.input)
const lineInput = z.strictObject(sampleTerrainLineTool.input)
const contoursInput = z.strictObject(readTerrainContoursTool.input)

type TerrainPoint = { x: number; z: number; yM: number; slopeDeg: number }
type TerrainEdge = { from: Vec2; to: Vec2; dropM: number; maxSlopeDeg: number }
export type TerrainSample = TerrainPoint & { areaM2: number }

export function parseInput<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  const parsed = schema.safeParse(input)
  if (!parsed.success) refuse('invalid_input', parsed.error.message)
  return parsed.data
}

/** What a read says where nobody has shaped the ground: it is the datum plane. */
export const FLAT_GROUND_NOTE =
  'No relief is shaped on this site: the ground is the flat datum plane at y = 0. Relief is shaped with shape_site_terrain and carve_terrain_pad.'

/** The sampling label of a flat-datum answer: nothing was sampled, the plane is the same everywhere. */
const FLAT_SAMPLING = {
  approximate: true,
  method: 'flat_datum',
  spacingM: 0,
  heightStepM: 0,
} as const

/** No authored ground means datum; an unreadable legacy field must not masquerade as flat. */
export function groundOf(nodes: SceneNodes): { site: SiteNode; field: TerrainField | null } {
  const sites = queryNodes(nodes, { type: 'site' }).filter(
    (node): node is SiteNode => node.type === 'site',
  )
  if (!sites.length) refuse('no_site', 'The scene has no site to read terrain from.')
  if (sites.length > 1)
    refuse('ambiguous_site', 'The scene has more than one site; its terrain is ambiguous.')
  const site = sites[0]
  if (!site) refuse('no_site', 'The scene has no site to read terrain from.')
  const field = persistedTerrainFieldOf(site, nodes)
  if ((!field && site.terrain !== undefined) || (field && !finiteField(field)))
    refuse('no_terrain', 'The persisted terrain field of the site cannot be read.')
  return { site, field }
}

function finiteField(field: TerrainField): boolean {
  const maxX = field.origin[0] + (field.cols - 1) * field.spacing
  const maxZ = field.origin[1] + (field.rows - 1) * field.spacing
  return (
    Number.isFinite(maxX) &&
    Number.isFinite(maxZ) &&
    field.heights.every((height) => Number.isFinite(height * field.step))
  )
}

/** A datum field wide enough to hold the footprint: every height is 0, so any spacing is exact. */
export function flatFieldOver(footprint: Vec2[]): TerrainField {
  const bounds = polygonBounds(footprint)
  const spacing = Math.max(DEFAULT_TERRAIN_SPACING, Math.max(bounds.width, bounds.depth) / 100)
  return createTerrainField({
    origin: [bounds.minX - spacing, bounds.minZ - spacing],
    spacing,
    cols: Math.ceil(bounds.width / spacing) + 3,
    rows: Math.ceil(bounds.depth / spacing) + 3,
  })
}

export function pointOf(point: number[]): Vec2 {
  const [x, z] = point
  if (x === undefined || z === undefined || !Number.isFinite(x) || !Number.isFinite(z))
    refuse('invalid_input', 'A terrain point must be two finite coordinates [x,z].')
  return [x, z]
}

export function polygonEdges(polygon: Vec2[]): [Vec2, Vec2][] {
  return polygon.map((from, index) => {
    const to = polygon[(index + 1) % polygon.length]
    if (!to) refuse('footprint_empty', 'The footprint has no next corner.')
    return [from, to]
  })
}

export function footprintOf(points: number[][]): Vec2[] {
  if (points.length < 3)
    refuse('footprint_empty', 'A footprint needs at least three corners enclosing area.')
  if (points.length > 512) refuse('sampling_limit', 'A footprint can have at most 512 corners.')
  const polygon = points.map(pointOf)
  const edges = polygonEdges(polygon)
  for (const [index, [from, to]] of edges.entries()) {
    if (distance2D(from, to) === 0) refuse('invalid_polygon', 'The footprint has a collapsed edge.')
    for (let next = index + 2; next < edges.length; next++) {
      if (index === 0 && next === edges.length - 1) continue
      const edge = edges[next]
      if (edge && segmentsIntersect(from, to, edge[0], edge[1]))
        refuse('invalid_polygon', 'The footprint intersects itself.')
    }
  }
  const area = polygonArea(polygon)
  if (!Number.isFinite(area)) refuse('invalid_polygon', 'The footprint area is not finite.')
  if (area <= 1e-10) refuse('footprint_empty', 'The footprint encloses no measurable area.')
  return polygon
}

function requireBudget(count: number): void {
  if (!Number.isFinite(count) || count > MAX_SAMPLES)
    refuse(
      'sampling_limit',
      `The request exceeds ${MAX_SAMPLES} terrain samples; use a larger cellM or stepM.`,
    )
}

function samplePoint(field: TerrainField, point: Vec2): TerrainPoint {
  const [x, z] = point
  const yM = heightAt(field, x, z)
  const slopeDeg = (slopeAt(field, x, z) * 180) / Math.PI
  if (!Number.isFinite(yM) || !Number.isFinite(slopeDeg))
    refuse('no_terrain', 'The persisted terrain cannot produce finite ground facts.')
  return { x, z, yM, slopeDeg }
}

export function segmentSteps(from: Vec2, to: Vec2, stepM: number): number {
  return Math.ceil(distance2D(from, to) / stepM)
}

export function segmentPoints(from: Vec2, to: Vec2, steps: number): Vec2[] {
  if (steps === 0) return [from]
  return Array.from({ length: steps + 1 }, (_, index): Vec2 => {
    if (index === 0) return from
    if (index === steps) return to
    const fraction = index / steps
    return [from[0] + (to[0] - from[0]) * fraction, from[1] + (to[1] - from[1]) * fraction]
  })
}

export function gridFor(polygon: Vec2[], cellM: number) {
  const bounds = polygonBounds(polygon)
  const cols = Math.max(1, Math.ceil(bounds.width / cellM))
  const rows = Math.max(1, Math.ceil(bounds.depth / cellM))
  const edgeCount = polygonEdges(polygon).reduce(
    (sum, [from, to]) => sum + segmentSteps(from, to, cellM) + 1,
    0,
  )
  requireBudget(cols * rows + edgeCount + polygon.length)
  return { ...bounds, cols, rows, widthM: bounds.width / cols, depthM: bounds.depth / rows }
}

export function interiorSamples(
  field: TerrainField,
  polygon: Vec2[],
  grid: ReturnType<typeof gridFor>,
): TerrainSample[] {
  const samples: TerrainSample[] = []
  for (let row = 0; row < grid.rows; row++) {
    for (let col = 0; col < grid.cols; col++) {
      const point: Vec2 = [
        grid.minX + (col + 0.5) * grid.widthM,
        grid.minZ + (row + 0.5) * grid.depthM,
      ]
      if (!pointInPolygon(point, polygon)) continue
      samples.push({ ...samplePoint(field, point), areaM2: grid.widthM * grid.depthM })
    }
  }
  if (!samples.length)
    refuse(
      'sampling_insufficient',
      'No interior midpoint was sampled; ground areas and mean slope are unknown. Use a finer cellM.',
    )
  return samples
}

export function edgeSamples(field: TerrainField, polygon: Vec2[], cellM: number) {
  const samples: TerrainPoint[] = []
  const edges: TerrainEdge[] = []
  for (const [from, to] of polygonEdges(polygon)) {
    const points = segmentPoints(from, to, segmentSteps(from, to, cellM)).map((point) =>
      samplePoint(field, point),
    )
    samples.push(...points)
    edges.push({
      from,
      to,
      dropM: heightAt(field, from[0], from[1]) - heightAt(field, to[0], to[1]),
      maxSlopeDeg: Math.max(...points.map((point) => point.slopeDeg)),
    })
  }
  return { samples, edges }
}

export function samplingOf(field: TerrainField, method: string, sampleCount: number) {
  return {
    approximate: true,
    method,
    spacingM: field.spacing,
    heightStepM: field.step,
    sampleCount,
  }
}

function cornerOf(field: TerrainField, point: Vec2) {
  const sampled = samplePoint(field, point)
  const normal = normalAt(field, point[0], point[1])
  if (!normal.every(Number.isFinite))
    refuse('no_terrain', 'The persisted terrain cannot produce a finite ground normal.')
  return { x: sampled.x, z: sampled.z, slopeDeg: sampled.slopeDeg, normal }
}

function summarizeSamples(samples: TerrainPoint[], interior: TerrainSample[]) {
  const minM = Math.min(...samples.map((point) => point.yM))
  const maxM = Math.max(...samples.map((point) => point.yM))
  const areaM2 = interior.reduce((sum, point) => sum + point.areaM2, 0)
  if (!Number.isFinite(maxM - minM) || !Number.isFinite(areaM2) || areaM2 <= 0)
    refuse(
      'sampling_insufficient',
      'Sampled relief or area is not representable; terrain facts are unknown.',
    )
  return {
    hasTerrain: true,
    flat: minM === maxM,
    reliefM: maxM - minM,
    minM,
    maxM,
    datumM: 0,
    slopeMeanDeg: interior.reduce(
      (sum, point) => sum + point.slopeDeg * (point.areaM2 / areaM2),
      0,
    ),
    slopeMaxDeg: Math.max(...samples.map((point) => point.slopeDeg)),
    areaAboveGradeM2: interior.reduce((sum, point) => sum + (point.yM > 0 ? point.areaM2 : 0), 0),
    areaBelowGradeM2: interior.reduce((sum, point) => sum + (point.yM < 0 ? point.areaM2 : 0), 0),
  }
}

/** The facts of ground nobody has shaped: level at the datum over the whole footprint. */
function flatSiteTerrain(footprint: Vec2[], cellM: number | undefined) {
  return {
    hasTerrain: false,
    flat: true,
    reliefM: 0,
    minM: 0,
    maxM: 0,
    datumM: 0,
    slopeMeanDeg: 0,
    slopeMaxDeg: 0,
    slopeAtCorners: footprint.map(([x, z]) => ({ x, z, slopeDeg: 0, normal: [0, 1, 0] })),
    edgeDrops: polygonEdges(footprint).map(([from, to]) => ({
      from,
      to,
      dropM: 0,
      maxSlopeDeg: 0,
    })),
    areaAboveGradeM2: 0,
    areaBelowGradeM2: 0,
    note: FLAT_GROUND_NOTE,
    sampling: { ...FLAT_SAMPLING, sampleCount: 0, cellM: cellM ?? 0 },
  }
}

function geographicDatumFields(site: SiteNode) {
  const sample = (
    site.metadata as
      | { terrainSample?: { datumFt?: unknown; datumM?: unknown; source?: unknown } }
      | undefined
  )?.terrainSample
  const datumM =
    typeof sample?.datumM === 'number' && Number.isFinite(sample.datumM)
      ? sample.datumM
      : typeof sample?.datumFt === 'number' && Number.isFinite(sample.datumFt)
        ? sample.datumFt * 0.3048
        : null
  if (datumM === null) return {}
  const rounded = Math.round(datumM * 100) / 100
  return {
    datumAboveSeaLevelM: rounded,
    seaLevelM: Math.round(-rounded * 100) / 100,
    ...(typeof sample?.source === 'string' ? { demSource: sample.source } : {}),
  }
}

export const readSiteTerrain: AgentOperation<z.infer<typeof readInput>> = (nodes, raw) => {
  const input = parseInput(readInput, raw)
  const { site, field } = groundOf(nodes)
  const footprint = footprintOf(input.footprint ?? site.polygon.points)
  const geoDatum = geographicDatumFields(site)
  if (!field) return { result: { ...flatSiteTerrain(footprint, input.cellM), ...geoDatum } }
  const cellM = input.cellM ?? field.spacing
  const interior = interiorSamples(field, footprint, gridFor(footprint, cellM))
  const boundary = edgeSamples(field, footprint, cellM)
  const samples = [...interior, ...boundary.samples]
  const slopeAtCorners = footprint.map((point) => cornerOf(field, point))
  return {
    result: {
      ...summarizeSamples(samples, interior),
      ...geoDatum,
      breaks: terrainBreaksOf(site, nodes).map((terrainBreak) =>
        terrainBreakFacts(terrainBreak, field),
      ),
      slopeAtCorners,
      edgeDrops: boundary.edges,
      sampling: {
        ...samplingOf(field, 'midpoint_grid_and_boundary', samples.length + slopeAtCorners.length),
        cellM,
      },
    },
  }
}

export const sampleTerrainLine: AgentOperation<z.infer<typeof lineInput>> = (nodes, raw) => {
  const input = parseInput(lineInput, raw)
  const { site, field } = groundOf(nodes)
  const from = pointOf(input.from)
  const to = pointOf(input.to)
  const stepM = input.stepM ?? field?.spacing ?? DEFAULT_TERRAIN_SPACING
  const steps = segmentSteps(from, to, stepM)
  requireBudget(steps + 1)
  const points = segmentPoints(from, to, steps).map((point) =>
    field ? samplePoint(field, point) : { x: point[0], z: point[1], yM: 0, slopeDeg: 0 },
  )
  const actualStepM = steps ? distance2D(from, to) / steps : 0
  if (!field)
    return {
      result: {
        points,
        note: FLAT_GROUND_NOTE,
        sampling: { ...FLAT_SAMPLING, sampleCount: points.length, stepM, actualStepM },
      },
    }
  return {
    result: {
      points,
      breaks: terrainBreaksOf(site, nodes).map((terrainBreak) =>
        terrainBreakFacts(terrainBreak, field),
      ),
      sampling: {
        ...samplingOf(field, 'even_segment_samples', points.length),
        stepM,
        actualStepM,
      },
    },
  }
}

function requireContourBudget(field: TerrainField, intervalM: number): void {
  const sampleCount = field.cols * field.rows
  if (!Number.isSafeInteger(sampleCount) || sampleCount > MAX_CONTOUR_VISITS)
    refuse(
      'contour_limit',
      'The contour extent exceeds 2,000,000 samples; request contours on a smaller terrain extent.',
    )
  let minM = Infinity
  let maxM = -Infinity
  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.cols; col++) {
      const height = heightAt(
        field,
        field.origin[0] + col * field.spacing,
        field.origin[1] + row * field.spacing,
      )
      minM = Math.min(minM, height)
      maxM = Math.max(maxM, height)
    }
  }
  const first = Math.ceil(minM / intervalM)
  const last = Math.floor(maxM / intervalM)
  const levelCount = Math.max(0, last - first + 1)
  // The primitive silently returns [] past 400 intervals; never mistake that for no contours.
  if (
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    last - first > 400 ||
    levelCount * (field.cols - 1) * (field.rows - 1) > MAX_CONTOUR_VISITS
  )
    refuse(
      'contour_limit',
      'The contour request exceeds 400 level intervals or 2,000,000 cell-level visits; use a larger intervalM.',
    )
}

export const readTerrainContours: AgentOperation<z.infer<typeof contoursInput>> = (nodes, raw) => {
  const input = parseInput(contoursInput, raw)
  const { site, field } = groundOf(nodes)
  const lot = footprintOf(site.polygon.points)
  const intervalM = input.intervalM ?? 1
  if (!field)
    return {
      result: {
        datum: 0,
        lines: [],
        note: FLAT_GROUND_NOTE,
        sampling: { ...FLAT_SAMPLING, sampleCount: 0, intervalM },
      },
    }
  requireContourBudget(field, intervalM)
  const lines = terrainContours(field, intervalM, lot).map(({ levelM, points }) => ({
    levelM,
    points,
  }))
  const sampleCount = lines.reduce((sum, line) => sum + line.points.length, 0)
  if (sampleCount > MAX_SAMPLES)
    refuse(
      'contour_limit',
      `The contour result exceeds ${MAX_SAMPLES} vertices; use a larger intervalM.`,
    )
  return {
    result: {
      datum: 0,
      lines,
      breaks: terrainBreaksOf(site, nodes).map((terrainBreak) =>
        terrainBreakFacts(terrainBreak, field),
      ),
      sampling: {
        ...samplingOf(
          field,
          field.terrainBreaks?.length
            ? 'marching_squares_break_cells_omitted'
            : 'marching_squares_midpoint_mask',
          sampleCount,
        ),
        intervalM,
      },
    },
  }
}
