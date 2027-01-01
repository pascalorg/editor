import type { z } from 'zod'
import { refuse } from '../agent-tools/refusal'
import type { shapeSiteTerrainTool } from '../agent-tools/terrain'
import { COAST_VERBS, type CoastVerb } from '../agent-tools/terrain-coast'
import { segmentsIntersect } from '../lib/polygon-relations'
import {
  type BeachProfile,
  bandBeyond,
  basinBand,
  beachBand,
  COAST_DEFAULTS,
  COAST_LIMITS,
  type GroundBand,
  type IslandProfile,
  islandBand,
  islandReachM,
  islandToeM,
  offshoreSlopeFor,
  sandRipple,
  seawardOf,
  shoreDistance,
  withinBand,
} from '../lib/terrain-coastal'
import { heightAt, quantize, type TerrainField } from '../lib/terrain-field'
import { persistedTerrainFieldOf } from '../lib/terrain-source-persisted'
import { planTerrainTileKeeps } from '../lib/terrain-tile-write'
import type { SiteNode } from '../schema'
import { distance2D, pointInPolygon, polygonBounds, type Vec2 } from '../services/plan-geometry'
import { applySceneChanges } from './apply-changes'
import { pointOf, samplingOf } from './terrain'
import { waterOver } from './terrain-coastal-facts'
import { coastalStructures, standingStructures } from './terrain-coastal-structures'
import {
  areaBounds,
  editingField,
  fieldSamplesIn,
  type ShapingArea,
  terrainWriteOutcome,
} from './terrain-editing'
import { outlineDistance } from './terrain-grade-geometry'
import type { SceneChanges, SceneNodes } from './types'

type ShapeInput = z.infer<z.ZodObject<typeof shapeSiteTerrainTool.input>>
type CoastInput = ShapeInput & { verb: CoastVerb }

export const isCoastVerb = (verb: ShapeInput['verb']): verb is CoastVerb =>
  (COAST_VERBS as readonly string[]).includes(verb)

/** How far outside its area a verb may bank back to the ground that was there. */
const MAX_REACH_M = 160
const LISTED = 20
/** Dry land lost to the banks of a shape past this is said. */
const DROWNED_M2 = 10
/** A structure's base that moved less than this kept its height. */
const MOVED_M = 0.02

const ONLY_FOR: Record<string, readonly CoastVerb[]> = {
  shoreline: ['shoreline'],
  seaward: ['shoreline'],
  beachSlopePercent: ['shoreline'],
  beachWidthM: ['shoreline'],
  run: ['island', 'seabed'],
}

/** A setting the verb would not read is refused: ignored, it would look obeyed. */
function requireOwnSettings(input: CoastInput): void {
  const { verb } = input
  for (const [key, verbs] of Object.entries(ONLY_FOR))
    if (input.coast?.[key as keyof typeof input.coast] !== undefined && !verbs.includes(verb))
      refuse(
        'invalid_input',
        `coast.${key} is a setting of ${verbs.join(' and ')}, not of ${verb}.`,
      )
  for (const key of ['strength', 'softness', 'surface', 'color', 'zoneId'] as const)
    if (input[key] !== undefined)
      refuse('invalid_input', `${key} does not apply to ${verb}, which draws its own slopes.`)
  if (verb === 'seabed' && input.heightM !== undefined)
    refuse(
      'invalid_input',
      'seabed takes its depth from coast.seabedDepthM, metres under the water, not from heightM.',
    )
  if (verb === 'island' && input.noiseM !== undefined)
    refuse('invalid_input', 'noiseM does not apply to island: its plateau is level.')
}

type Shape = {
  band: (point: Vec2, outsideM: number) => GroundBand
  reachM: number
  seabedM: number
  /** Whether what was written reaches the seabed wherever the shape says it should. */
  reached: (after: (point: Vec2) => number, written: (point: Vec2) => boolean) => boolean
  facts: Record<string, number>
}

const outsideOf = (area: ShapingArea, point: Vec2): number =>
  area.kind === 'circle'
    ? distance2D(point, area.center) - area.radiusM
    : outlineDistance(point, area.polygon)

/** The outline of an area, and the same `outM` metres outside it, as points about a metre apart. */
function ringAround(area: ShapingArea, outM: number): Vec2[] {
  const ring: Vec2[] = []
  if (area.kind === 'circle') {
    const radius = area.radiusM + outM
    const count = Math.min(720, Math.max(16, Math.ceil(2 * Math.PI * radius)))
    for (let i = 0; i < count; i++) {
      const turn = (2 * Math.PI * i) / count
      ring.push([
        area.center[0] + radius * Math.cos(turn),
        area.center[1] + radius * Math.sin(turn),
      ])
    }
    return ring
  }
  const { polygon } = area
  polygon.forEach((from, i) => {
    const to = polygon[(i + 1) % polygon.length]!
    const length = distance2D(from, to)
    if (length < 1e-6) return
    const normal: Vec2 = [(to[1] - from[1]) / length, -(to[0] - from[0]) / length]
    for (let k = 0; k < Math.ceil(length); k++) {
      const at: Vec2 = [
        from[0] + ((to[0] - from[0]) * k) / Math.ceil(length),
        from[1] + ((to[1] - from[1]) * k) / Math.ceil(length),
      ]
      for (const side of [1, -1]) {
        const out: Vec2 = [at[0] + normal[0] * outM * side, at[1] + normal[1] * outM * side]
        // Beside a corner or across a notch the offset lands nearer another edge: not on the ring.
        if (Math.abs(outlineDistance(out, polygon) - outM) < 0.01) ring.push(out)
      }
    }
  })
  return ring
}

function shorelineShape(
  site: SiteNode,
  input: CoastInput,
  area: ShapingArea,
  waterM: number,
  seabedDepthM: number,
  reliefM: number,
): Shape {
  const coast = input.coast ?? {}
  const given = coast.seaward ? pointOf(coast.seaward) : null
  const length = given ? Math.hypot(given[0], given[1]) : 0
  if (given && length < 1e-9)
    refuse('invalid_input', 'coast.seaward needs a direction from land to water, such as [1, 0].')
  const seaward = given
    ? ([given[0] / length, given[1] / length] as const)
    : seawardOf(site.water ?? {})
  if (!seaward)
    refuse(
      'invalid_input',
      'shoreline needs to know where the open water is: give coast.seaward, or declare it with set_site_water (shoreDirection or azimuthDeg).',
    )
  const middle = areaBounds(area)
  let line = coast.shoreline?.map(pointOf)
  if (!line) {
    const lot = polygonBounds(site.polygon.points as Vec2[])
    const offset = site.water?.shoreOffsetM
    line =
      offset === undefined
        ? [[(middle.minX + middle.maxX) / 2, (middle.minZ + middle.maxZ) / 2]]
        : [[lot.centerX + seaward[0] * offset, lot.centerZ + seaward[1] * offset]]
  }
  for (let i = 1; i < line.length; i++)
    for (let j = i + 2; j < line.length; j++)
      if (segmentsIntersect(line[i - 1]!, line[i]!, line[j - 1]!, line[j]!))
        refuse('invalid_input', 'coast.shoreline crosses itself.')
  const signed = shoreDistance(line, seaward)
  if (!signed)
    refuse(
      'invalid_input',
      'coast.shoreline runs along seaward instead of across it: the waterline has the land on one side and the water on the other.',
    )
  const beachSlope = (coast.beachSlopePercent ?? COAST_DEFAULTS.beachSlopePercent) / 100
  const uplandM = (input.heightM ?? waterM + COAST_DEFAULTS.uplandM) - waterM
  if (uplandM < 0)
    refuse(
      'invalid_input',
      `heightM is the least height of the dry land behind the beach: at or over the water at ${waterM} m.`,
    )
  const outline = ringAround(area, 0)
  const seawardM = Math.max(...outline.map(([x, z]) => signed(x, z)))
  if (seawardM <= 0 || outline.every(([x, z]) => signed(x, z) >= 0))
    refuse(
      'invalid_input',
      'The waterline does not cross the area: the area must hold both dry land and sea. Move it, or give coast.shoreline.',
    )
  const offshoreSlope = offshoreSlopeFor({ seabedDepthM, beachSlope }, seawardM)
  const beach: BeachProfile = {
    waterM,
    seabedDepthM,
    beachSlope,
    beachWidthM: coast.beachWidthM ?? COAST_DEFAULTS.beachWidthM,
    uplandM,
    offshoreSlope,
  }
  const amplitudeM = input.noiseM ?? 0
  const seed = input.seed ?? 1
  const seabedM = waterM - seabedDepthM
  return {
    band: ([x, z], outsideM) => {
      const s = signed(x, z)
      const ripple = amplitudeM ? amplitudeM * sandRipple(s, x, z, seed) : 0
      const band = beachBand(beach, s, ripple)
      return outsideM > 0 ? bandBeyond(band, outsideM, COAST_DEFAULTS.bankRun) : band
    },
    reachM: COAST_DEFAULTS.bankRun * (seabedDepthM + Math.max(uplandM, reliefM)),
    seabedM,
    reached: () => beachBand(beach, seawardM).ceil <= seabedM + 0.05,
    facts: {
      beachSlopePercent: Math.round(beachSlope * 1000) / 10,
      offshoreSlopePercent: Math.round(offshoreSlope * 1000) / 10,
    },
  }
}

function islandShape(
  input: CoastInput,
  area: ShapingArea,
  waterM: number,
  seabedDepthM: number,
  highestM: number,
  lowestM: number,
): Shape {
  const L = COAST_LIMITS
  const plateauM = input.heightM ?? waterM + COAST_DEFAULTS.freeboardM
  if (plateauM < waterM + L.minFreeboardM)
    refuse(
      'invalid_input',
      `An island's plateau stands at least ${L.minFreeboardM} m over the water at ${waterM} m: heightM ${plateauM} is under ${waterM + L.minFreeboardM}.`,
    )
  if (seabedDepthM < L.minIslandDepthM)
    refuse(
      'invalid_input',
      `An island's skirt goes at least ${L.minIslandDepthM} m under the water: coast.seabedDepthM ${seabedDepthM} is less.`,
    )
  const seabedM = waterM - seabedDepthM
  const run = input.coast?.run ?? COAST_DEFAULTS.skirtRun
  const island: IslandProfile = { plateauM, seabedM, run, bankRun: COAST_DEFAULTS.bankRun }
  return {
    band: (_point, outsideM) => islandBand(island, outsideM),
    reachM: islandReachM(island, highestM, lowestM),
    seabedM,
    reached: (after, written) =>
      ringAround(area, islandToeM(island)).every(
        (point) => written(point) && after(point) <= seabedM + 0.3,
      ),
    facts: { plateauM, run },
  }
}

function basinShape(
  input: CoastInput,
  waterM: number,
  seabedDepthM: number,
  highestM: number,
): Shape {
  const seabedM = waterM - seabedDepthM
  const run = input.coast?.run ?? COAST_DEFAULTS.bankRun
  const amplitudeM = input.noiseM ?? 0
  const seed = input.seed ?? 1
  return {
    band: ([x, z], outsideM) =>
      basinBand(
        seabedM,
        run,
        outsideM,
        amplitudeM ? (amplitudeM * (1 + sandRipple(z, x, z, seed))) / 2 : 0,
      ),
    reachM: run * Math.max(0, highestM - seabedM),
    seabedM,
    reached: () => true,
    facts: { run },
  }
}

/** The highest and lowest ground about an area, on a coarse grid. */
function reliefAbout(site: SiteNode, nodes: SceneNodes, area: ShapingArea) {
  const field = persistedTerrainFieldOf(site, nodes)
  if (!field) return { highestM: 0, lowestM: 0 }
  const box = areaBounds(area)
  let highestM = Number.NEGATIVE_INFINITY
  let lowestM = Number.POSITIVE_INFINITY
  const margin = 30
  const steps = 48
  for (let i = 0; i <= steps; i++)
    for (let j = 0; j <= steps; j++) {
      const y = heightAt(
        field,
        box.minX - margin + ((box.maxX - box.minX + 2 * margin) * i) / steps,
        box.minZ - margin + ((box.maxZ - box.minZ + 2 * margin) * j) / steps,
      )
      highestM = Math.max(highestM, y)
      lowestM = Math.min(lowestM, y)
    }
  return { highestM, lowestM }
}

const round = (value: number, digits = 2) => {
  const k = 10 ** digits
  return Math.round(value * k) / k + 0
}

type Tally = {
  heights: Int16Array
  written: Uint8Array
  changedSamples: number
  before: { minM: number; maxM: number }
  after: { minM: number; maxM: number }
  dry: number
  wet: number
  /** Samples outside the area that stood dry and are now under water. */
  drowned: number
  cutM3: number
  fillM3: number
}

/** The area and its banks moved into the shape's band, with what that moved. */
function writeBand(
  field: TerrainField,
  shape: Shape,
  area: ShapingArea,
  reachM: number,
  waterM: number,
  property: Vec2[] | null,
): Tally {
  const box = areaBounds(area)
  const cellM2 = field.spacing * field.spacing
  const out: Tally = {
    heights: new Int16Array(field.heights),
    written: new Uint8Array(field.heights.length),
    changedSamples: 0,
    before: { minM: Number.POSITIVE_INFINITY, maxM: Number.NEGATIVE_INFINITY },
    after: { minM: Number.POSITIVE_INFINITY, maxM: Number.NEGATIVE_INFINITY },
    dry: 0,
    wet: 0,
    drowned: 0,
    cutM3: 0,
    fillM3: 0,
  }
  for (const { index, point } of fieldSamplesIn(field, {
    minX: box.minX - reachM,
    minZ: box.minZ - reachM,
    maxX: box.maxX + reachM,
    maxZ: box.maxZ + reachM,
  })) {
    const outsideM = outsideOf(area, point)
    if (outsideM > reachM || (property && !pointInPolygon(point, property))) continue
    const beforeQ = field.heights[index] ?? 0
    const beforeM = beforeQ * field.step
    const nextQ = quantize(field, withinBand(beforeM, shape.band(point, outsideM)))
    out.written[index] = 1
    out.heights[index] = nextQ
    if (outsideM > 0 && nextQ === beforeQ) continue
    const nextM = nextQ * field.step
    if (nextQ !== beforeQ) out.changedSamples++
    out.before = {
      minM: Math.min(out.before.minM, beforeM),
      maxM: Math.max(out.before.maxM, beforeM),
    }
    out.after = { minM: Math.min(out.after.minM, nextM), maxM: Math.max(out.after.maxM, nextM) }
    if (nextM < waterM) out.wet++
    else out.dry++
    if (outsideM > 0 && beforeM > waterM && nextM < waterM) out.drowned++
    if (nextM < beforeM) out.cutM3 += (beforeM - nextM) * cellM2
    else out.fillM3 += (nextM - beforeM) * cellM2
  }
  return out
}

/** The largest step between a sample that was written and one beside it that was not, inside the lot when the write is. */
function edgeStepOf(
  field: TerrainField,
  { heights, written }: Tally,
  property: Vec2[] | null,
): number {
  let step = 0
  for (let index = 0; index < heights.length; index++) {
    if (!written[index]) continue
    const col = index % field.cols
    const inside = (at: number) =>
      !property ||
      pointInPolygon(
        [
          field.origin[0] + (at % field.cols) * field.spacing,
          field.origin[1] + Math.floor(at / field.cols) * field.spacing,
        ],
        property,
      )
    for (const beside of [
      col > 0 ? index - 1 : -1,
      col < field.cols - 1 ? index + 1 : -1,
      index - field.cols,
      index + field.cols,
    ])
      if (beside >= 0 && beside < heights.length && !written[beside]) {
        const rise = Math.abs((heights[index] ?? 0) - (heights[beside] ?? 0))
        if (rise > step && inside(beside)) step = rise
      }
  }
  return step * field.step
}

/** What the write did to what stands there: bases that moved with the ground, and those now hanging. */
function structuresAfter(site: SiteNode, before: SceneNodes, after: SceneNodes, waterM: number) {
  const was = new Map(standingStructures(before).map((each) => [each.id, each.baseYM]))
  const standing = standingStructures(after)
  const moved = standing
    .flatMap(({ id, type, name, baseYM }) => {
      const byM = baseYM - (was.get(id) ?? baseYM)
      return Math.abs(byM) > MOVED_M
        ? [{ id, type, ...(name ? { name } : {}), byM: round(byM) }]
        : []
    })
    .sort((a, b) => Math.abs(b.byM) - Math.abs(a.byM))
  const field = persistedTerrainFieldOf(site, after)
  const hanging = coastalStructures(
    after,
    standing,
    waterOver(site, waterM, (x, z) => (field ? heightAt(field, x, z) : 0)),
  ).filter(({ status }) => status === 'hanging')
  return {
    movedCount: moved.length,
    moved: moved.slice(0, LISTED),
    hangingCount: hanging.length,
    hanging: hanging.slice(0, LISTED).map((each) => ({
      id: each.id,
      type: each.type,
      ...(each.name ? { name: each.name } : {}),
      baseYM: round(each.baseYM),
      seabedYM: round(each.seabedYM),
      gapM: round(each.gapM),
      footingMinYM: round(each.footingMinYM),
    })),
  }
}

/** `shape_site_terrain` with a shoreline, an island or a seabed. */
export function shapeCoast(
  nodes: SceneNodes,
  site: SiteNode,
  input: CoastInput,
  area: ShapingArea,
  property: Vec2[],
) {
  requireOwnSettings(input)
  const waterM = input.coast?.waterLevelM ?? site.water?.levelM
  if (waterM === undefined)
    refuse(
      'invalid_input',
      `${input.verb} needs a water level: declare the water with set_site_water first, or give coast.waterLevelM.`,
    )
  const seabedDepthM = input.coast?.seabedDepthM ?? COAST_DEFAULTS.seabedDepthM
  const { highestM, lowestM } = reliefAbout(site, nodes, area)
  const shape =
    input.verb === 'shoreline'
      ? shorelineShape(site, input, area, waterM, seabedDepthM, Math.max(0, highestM - waterM))
      : input.verb === 'island'
        ? islandShape(input, area, waterM, seabedDepthM, highestM, lowestM)
        : basinShape(input, waterM, seabedDepthM, highestM)
  const reachM = Math.min(MAX_REACH_M, shape.reachM + 1)
  const field = editingField(site, nodes, area, reachM + 1)
  const inLot = input.scope !== 'context'
  const tally = writeBand(field, shape, area, reachM, waterM, inLot ? property : null)
  if (tally.changedSamples === 0)
    refuse('no_change', 'The ground already has this shape; nothing was written.')

  const shaped = { ...field, heights: tally.heights }
  const seabedReached =
    tally.after.minM <= shape.seabedM + 0.05 &&
    shape.reached(
      ([x, z]) => heightAt(shaped, x, z),
      (point) => !inLot || pointInPolygon(point, property),
    )
  const edgeStepM = edgeStepOf(field, tally, inLot ? property : null)
  const cellM2 = field.spacing * field.spacing
  const outcome = terrainWriteOutcome(site, nodes, field, tally.heights, {
    changedSamples: tally.changedSamples,
    beforeMinMaxM: tally.before,
    afterMinMaxM: tally.after,
    touchedM2: (tally.dry + tally.wet) * cellM2,
    sampling: samplingOf(field, 'field_samples_in_area_and_banks', tally.dry + tally.wet),
  })
  const kept = planTerrainTileKeeps(
    site,
    nodes,
    applySceneChanges(nodes, outcome.changes),
    (x, z) => !inLot || pointInPolygon([x, z], property),
  )
  const changes: SceneChanges = {
    ...outcome.changes,
    create: [
      ...(outcome.changes.create ?? []),
      ...kept.map((node) => ({ node, parentId: site.id })),
    ],
  }
  const drownedM2 = tally.drowned * cellM2
  const structures = structuresAfter(site, nodes, applySceneChanges(nodes, changes), waterM)
  const notes = [
    ...(site.water
      ? []
      : [
          `No water is declared on this site, so none is drawn at ${waterM} m: set_site_water draws it, and the sea and its bed past the lot.`,
        ]),
    ...(site.water && Math.abs(site.water.levelM - waterM) > 0.01
      ? [`The declared water stands at ${site.water.levelM} m, not at ${waterM} m.`]
      : []),
    ...(seabedReached
      ? []
      : [
          input.verb === 'island'
            ? `The skirt does not reach the seabed all round: ${inLot ? 'the property line cuts it (move the island in, or use scope context)' : 'it runs out before it does'}.`
            : 'The area ends before the slope reaches the seabed: extend it seaward, or ask for less depth.',
        ]),
    ...(drownedM2 > DROWNED_M2
      ? [
          `Outside the area, its banks put ${Math.round(drownedM2)} m2 of dry land under water: keep the area further from the shore, or ask for less depth${input.verb === 'shoreline' ? '' : ' or a steeper run'}, to keep the beach there.`,
        ]
      : []),
    ...(edgeStepM > 1
      ? [
          `The ground steps up to ${edgeStepM.toFixed(2)} m at the edge of what was written: ground there stands too far over it to bank back within ${MAX_REACH_M} m.`,
        ]
      : []),
    ...(structures.movedCount
      ? [
          `${structures.movedCount} structure(s) that rest on the ground moved with it (up to ${structures.moved[0]?.byM} m): check their heights.`,
        ]
      : []),
  ]
  return {
    changes,
    result: {
      ...outcome.result,
      coast: {
        waterLevelM: round(waterM),
        seabedM: round(shape.seabedM),
        seabedReached,
        deepestM: round(Math.max(0, waterM - tally.after.minM)),
        ...shape.facts,
        dryM2: round(tally.dry * cellM2, 1),
        wetM2: round(tally.wet * cellM2, 1),
        cutM3: round(tally.cutM3, 1),
        fillM3: round(tally.fillM3, 1),
        edgeStepM: round(edgeStepM),
        structures,
        notes,
      },
    },
  }
}
