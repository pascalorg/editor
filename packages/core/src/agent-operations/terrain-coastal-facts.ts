import { COAST_LIMITS, seawardOf } from '../lib/terrain-coastal'
import { slopeAt, type TerrainField } from '../lib/terrain-field'
import type { SiteNode } from '../schema'
import { pointInPolygon, polygonBounds, type Vec2 } from '../services/plan-geometry'
import {
  type CoastalStructure,
  coastalStructures,
  isWaterSheet,
  standingStructures,
  type WaterAt,
} from './terrain-coastal-structures'
import type { TerrainFinding } from './terrain-facts-types'
import type { SceneNodes } from './types'

/**
 * The ground at a water level: whether the water has a seabed, how its shore meets it, and what
 * stands in it with nothing under its base. Nothing is said of a scene with no water.
 */

const STRUCTURES_LISTED = 40
/** Water drawn as a floor this large is a sea, not a pool or a fountain. */
const WATER_SHEET_M2 = 400
const WITHOUT_SEABED_M2 = 10
/** Ground at the water's own height is the edge of a shore up to this share of the lot, a sheet past it. */
const FLUSH_SHARE = 0.1

export type CoastalFacts = {
  waterLevelM: number
  waterFrom: 'site_water' | 'input'
  seabed: { lowestM: number; deepestM: number; wetM2: number; withoutSeabedM2: number }
  dryM2: number
  shore: { lengthM: number; meanPercent: number; steepestDeg: number; abruptLengthM: number }
  structures: CoastalStructure[]
  structureCount: number
  limits: typeof COAST_LIMITS
}

type CoastalSite = {
  nodes: SceneNodes
  site: SiteNode
  field: TerrainField | null
  ground: (x: number, z: number) => number
}

const round = (value: number, digits = 2) => {
  const k = 10 ** digits
  return Math.round(value * k) / k + 0
}

const roundedStructure = (each: CoastalStructure): CoastalStructure => ({
  ...each,
  at: [round(each.at[0]), round(each.at[1])],
  baseYM: round(each.baseYM),
  topYM: round(each.topYM),
  seabedYM: round(each.seabedYM),
  gapM: round(each.gapM),
  ...(each.overWaterM === undefined ? {} : { overWaterM: round(each.overWaterM) }),
  footingMinYM: round(each.footingMinYM),
  ...(each.lowerByM === undefined ? {} : { lowerByM: round(each.lowerByM) }),
})

/**
 * Where the declared water is meant to lie, as far as the declaration says: its polygon, or past the
 * shoreline of a coast whose offset is given. `null` when only the ground can say.
 */
function declaredWater(site: SiteNode): ((x: number, z: number) => boolean) | null {
  const water = site.water
  if (!water) return null
  if (water.polygon && (water.extent ?? 'polygon') === 'polygon') {
    const outline = water.polygon as Vec2[]
    return (x, z) => pointInPolygon([x, z], outline)
  }
  const seaward = seawardOf(water)
  if ((water.extent ?? 'coast') !== 'coast' || !seaward || water.shoreOffsetM === undefined)
    return null
  const box = polygonBounds(site.polygon.points as Vec2[])
  const line = box.centerX * seaward[0] + box.centerZ * seaward[1] + water.shoreOffsetM
  return (x, z) => x * seaward[0] + z * seaward[1] > line
}

/** What a structure check needs of the water: its level, the ground, and where it lies. */
export function waterOver(
  site: SiteNode,
  waterM: number,
  ground: (x: number, z: number) => number,
): WaterAt {
  const lot = site.polygon.points as Vec2[]
  const declared = declaredWater(site)
  const inLot = site.water?.extent === 'lot'
  const outlined = site.water?.extent === 'polygon' || (!site.water?.extent && site.water?.polygon)
  return {
    waterM,
    ground,
    // Ground under the level is wet wherever an open water reaches; ground flush with it is wet only
    // where the declaration puts water, when it says where.
    covers: (x, z) =>
      inLot
        ? pointInPolygon([x, z], lot)
        : !declared || declared(x, z) || (!outlined && ground(x, z) < waterM - COAST_LIMITS.flushM),
  }
}

/** Wet and dry ground over the lot, and the declared water that stands on ground at its own height. */
function seabedOf(
  site: SiteNode,
  waterM: number,
  lot: { points: Vec2[]; cellM2: number },
  water: WaterAt,
) {
  const L = COAST_LIMITS
  const declared = declaredWater(site)
  let lowestM = Number.POSITIVE_INFINITY
  let wet = 0
  let flush = 0
  let meant = 0
  let meantDry = 0
  for (const [x, z] of lot.points) {
    const heightM = water.ground(x, z)
    if (declared?.(x, z)) {
      meant++
      if (heightM > waterM - L.flushM) meantDry++
    }
    if (!water.covers(x, z)) continue
    lowestM = Math.min(lowestM, heightM)
    if (heightM < waterM - L.flushM) wet++
    else if (heightM <= waterM + L.flushM) flush++
  }
  const sheet = flush > FLUSH_SHARE * lot.points.length
  const without = meantDry > 0.5 * meant ? meantDry : sheet ? flush : 0
  return {
    lowestM: Number.isFinite(lowestM) ? lowestM : waterM,
    deepestM: Number.isFinite(lowestM) ? Math.max(0, waterM - lowestM) : 0,
    wetM2: wet * lot.cellM2,
    dryM2: (lot.points.length - wet) * lot.cellM2,
    withoutSeabedM2: without * lot.cellM2,
  }
}

/**
 * The waterline inside the lot, read where the ground crosses the level between neighbour samples.
 * At a wall or a cut face the slope is that of the ground on either side of it, never the face's.
 */
function shoreOf(
  { nodes, site, field }: CoastalSite,
  waterM: number,
  lot: { points: Vec2[]; cellM2: number },
  water: WaterAt,
) {
  const stepM = Math.sqrt(lot.cellM2)
  let lengthM = 0
  let abruptLengthM = 0
  let steepest = 0
  let slopes = 0
  if (field)
    for (const [x, z] of lot.points) {
      const here = water.ground(x, z) - waterM
      for (const [nx, nz] of [
        [x + stepM, z],
        [x, z + stepM],
      ] as Vec2[]) {
        const there = water.ground(nx, nz) - waterM
        if (here < 0 === there < 0) continue
        const t = here / (here - there)
        const at: Vec2 = [x + (nx - x) * t, z + (nz - z) * t]
        if (!pointInPolygon(at, site.polygon.points as Vec2[])) continue
        const slope = slopeAt(field, at[0], at[1])
        const [gx, gz] = [
          Math.abs(water.ground(at[0] + stepM, at[1]) - water.ground(at[0] - stepM, at[1])),
          Math.abs(water.ground(at[0], at[1] + stepM) - water.ground(at[0], at[1] - stepM)),
        ]
        // A straight shore crosses |nx| + |nz| lattice lines per step of its length.
        const runM = stepM * (gx + gz > 0 ? Math.hypot(gx, gz) / (gx + gz) : Math.PI / 4)
        lengthM += runM
        slopes += Math.tan(slope) * runM
        steepest = Math.max(steepest, slope)
        if ((slope * 180) / Math.PI > COAST_LIMITS.shoreCliffDeg) abruptLengthM += runM
      }
    }
  return {
    lengthM,
    meanPercent: lengthM ? (100 * slopes) / lengthM : 0,
    steepestDeg: (steepest * 180) / Math.PI,
    abruptLengthM,
  }
}

const titled = (each: { id: string; type: string; name?: string }) =>
  each.name ? `The ${each.type} "${each.name}" (${each.id})` : `The ${each.type} ${each.id}`

/** What to do about a hanging structure: shape a bed first, stand piers under a deck, or lower its base. */
function remedy(each: CoastalStructure, waterM: number): string {
  if (each.seabedYM > waterM - COAST_LIMITS.seabedMinM)
    return 'There is no seabed under it yet: shape one first (shape_site_terrain shoreline or seabed), then read this again.'
  const footing = `${each.footingMinYM.toFixed(2)} m, ${COAST_LIMITS.footingEmbedM} m into the ground there`
  if (each.spans)
    return `It is a deck: stand piers under it, their tops at its underside and their bases at ${footing}. A pier on the deck's own level is set on top of the deck unless its supportSlabId is "ground".`
  const lower = (each.lowerByM ?? 0).toFixed(2)
  if (!each.fix) return `Its base belongs at ${footing}, ${lower} m lower.`
  const whole =
    each.fix.position && !each.fix.height
      ? `, which moves it whole; to keep its top at ${each.topYM.toFixed(2)} m, make it ${lower} m taller as well`
      : ''
  return `Its base belongs at ${footing}, ${lower} m lower: update_node ${each.id} with ${JSON.stringify(each.fix)}${whole}.`
}

function hangingFinding(each: CoastalStructure, waterM: number): TerrainFinding {
  const over = each.overWaterM
  const heights = `(base ${each.baseYM.toFixed(2)} m, seabed ${each.seabedYM.toFixed(2)} m)`
  const next = remedy(each, waterM)
  return over === undefined
    ? {
        code: 'structure_off_seabed',
        id: each.id,
        value: each.gapM,
        message: `${titled(each)} hangs up to ${each.gapM.toFixed(2)} m over the seabed with nothing under it ${heights}. ${next}`,
      }
    : {
        code: 'structure_over_water',
        id: each.id,
        value: over,
        message: `${titled(each)} stops ${over.toFixed(2)} m over the water with nothing under it ${heights}. ${next}`,
      }
}

const sunkenFinding = (each: CoastalStructure, waterM: number): TerrainFinding => ({
  code: 'boat_under_water',
  id: each.id,
  value: round(waterM - each.topYM),
  message: `${titled(each)} lies whole under the water (base ${each.baseYM.toFixed(2)} m, top ${each.topYM.toFixed(2)} m, water ${waterM.toFixed(2)} m): what rests on the ground went down with it.${each.fix ? ` To float it: update_node ${each.id} with ${JSON.stringify(each.fix)}.` : ''}`,
})

/** The coastal facts and the findings past their limits, or `null` for a scene with no water. */
export function coastalFacts(
  coast: CoastalSite,
  lot: { points: Vec2[]; cellM2: number },
  waterLevelM?: number,
): { facts: CoastalFacts; open: TerrainFinding[] } | null {
  const { nodes, site, ground } = coast
  const waterM = waterLevelM ?? site.water?.levelM
  if (waterM === undefined) return null
  const water = waterOver(site, waterM, ground)
  const { dryM2, ...seabed } = seabedOf(site, waterM, lot, water)
  const shore = shoreOf(coast, waterM, lot, water)
  const standing = standingStructures(nodes)
  const structures = coastalStructures(nodes, standing, water).map(roundedStructure)
  const seabedMissing = seabed.withoutSeabedM2 >= WITHOUT_SEABED_M2

  const open: TerrainFinding[] = []
  if (seabedMissing)
    open.push({
      code: 'seabed_missing',
      id: site.id,
      value: round(seabed.withoutSeabedM2, 1),
      message: `The water at ${waterM.toFixed(2)} m has no seabed over ${Math.round(seabed.withoutSeabedM2)} m2 of the lot: the ground there stands at its surface or over it, so the water is a flat sheet with neither shore nor bed. shape_site_terrain shoreline over it raises the land behind the beach and sinks the sea side; seabed only deepens.`,
    })
  if (shore.abruptLengthM >= COAST_LIMITS.shoreCliffLengthM && site.water?.shoreStyle !== 'cliff')
    open.push({
      code: 'shore_abrupt',
      id: site.id,
      value: round(shore.steepestDeg, 1),
      message: `The ground meets the water in a face steeper than ${COAST_LIMITS.shoreCliffDeg} degrees (up to ${shore.steepestDeg.toFixed(0)}) along ${shore.abruptLengthM.toFixed(0)} m of the waterline, with no wall, and the declared shore is not a cliff. shape_site_terrain shoreline grades a beach there; island gives a plateau a skirt.`,
    })
  for (const each of standing) {
    if (!isWaterSheet(each, waterM)) continue
    const { width, depth } = polygonBounds(each.parts.flatMap((part) => part.outer))
    if (width * depth >= WATER_SHEET_M2)
      open.push({
        code: 'water_as_solid',
        id: each.id,
        value: round(width * depth, 1),
        message: `${titled(each)} is a solid sheet at the water level that hides the seabed. set_site_water draws the water itself; delete the sheet.`,
      })
  }
  for (const each of structures.slice(0, STRUCTURES_LISTED)) {
    if (each.status === 'hanging') open.push(hangingFinding(each, waterM))
    if (each.status === 'sunken') open.push(sunkenFinding(each, waterM))
  }

  return {
    facts: {
      waterLevelM: round(waterM),
      waterFrom: waterLevelM === undefined ? 'site_water' : 'input',
      seabed: {
        lowestM: round(seabed.lowestM),
        deepestM: round(seabed.deepestM),
        wetM2: round(seabed.wetM2, 1),
        withoutSeabedM2: round(seabed.withoutSeabedM2, 1),
      },
      dryM2: round(dryM2, 1),
      shore: {
        lengthM: round(shore.lengthM, 1),
        meanPercent: round(shore.meanPercent, 1),
        steepestDeg: round(shore.steepestDeg, 1),
        abruptLengthM: round(shore.abruptLengthM, 1),
      },
      structures: structures.slice(0, STRUCTURES_LISTED),
      structureCount: structures.length,
      limits: COAST_LIMITS,
    },
    open,
  }
}
