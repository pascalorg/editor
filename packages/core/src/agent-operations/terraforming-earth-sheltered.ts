import { refuse } from '../agent-tools/refusal'
import { buildingTopOver, earthOverStorey } from '../lib/earth-cover'
import { area as areaOf, intersection } from '../lib/polygon-boolean'
import { heightAt, quantize, slopeAt } from '../lib/terrain-field'
import { persistedTerrainFieldOf } from '../lib/terrain-source-persisted'
import type { AnyNode, AnyNodeId, BuildingNode, LevelNode } from '../schema'
import { pointInPolygon, polygonBounds, type Vec2 } from '../services/plan-geometry'
import { levelPlaneWorldY } from '../services/storey'
import { applySceneChanges } from './apply-changes'
import { groundUnder, requireSampleBudget, round, seatLevel } from './terraforming'
import { groundOf, pointOf, samplingOf } from './terrain'
import { editingField, fieldSamplesIn, propertyOf, terrainWriteOutcome } from './terrain-editing'
import { outlineDistance } from './terrain-grade-geometry'
import { gradeWallsOf } from './terrain-grade-pads'
import { SEAT_DEFAULTS, type SeatInput, seatedFacts } from './terrain-seat-house'
import { edgeFacing, resolveFlights } from './terrain-steps'
import type { SceneChanges, SceneNodes } from './types'

const DEFAULTS = { coverM: 0.8, run: 2.5 } as const
/** The write lattice (m): the ground can only turn from one height to another across one cell of it. */
const LATTICE_M = 0.5
/** Beside the apron the earth rises this many metres out per metre up: under the 45 degrees of a bank. */
const SHOULDER_RUN = 1.2
/** Share of the cover left at the lip over the open wall, and how far back it reaches the whole. */
const LIP = { share: 0.4, backM: 1.5 } as const
/** The crown over the roof climbs at the pad's fall for this far in from the walls, then runs level. */
const CROWN_M = 3
/** Walls within 45 degrees of the open side are open too: a bay, a round front. */
const OPEN_COS = 0.7
/** Longer than any berm. */
const LANE_M = 200
/** Ground across the footprint falling less than this (m) has no downhill side. */
const LEVEL_FALL_M = 0.05

type OpenEdge = {
  from: Vec2
  to: Vec2
  normal: Vec2
  lengthM: number
  apron: Vec2[]
  bay: Vec2[]
  lane: Vec2[]
}

const smooth = (t: number) => {
  const u = Math.max(0, Math.min(1, t))
  return u * u * (3 - 2 * u)
}

/** Outside a polygon, the distance to it; 0 inside. */
const beyond = (point: Vec2, polygon: Vec2[]) => Math.max(0, outlineDistance(point, polygon))

/** Downhill across the house, or +Z where the ground lies level under it. */
function downhill(outline: Vec2[], ground: (x: number, z: number) => number): Vec2 {
  const { minX, maxX, minZ, maxZ } = polygonBounds(outline)
  const [midX, midZ] = [(minX + maxX) / 2, (minZ + maxZ) / 2]
  const dx = ground(maxX, midZ) - ground(minX, midZ)
  const dz = ground(midX, maxZ) - ground(midX, minZ)
  const fall = Math.hypot(dx, dz)
  return fall < LEVEL_FALL_M ? [0, 1] : [-dx / fall, -dz / fall]
}

/** How far before the line of an open wall a point lies; negative behind it. */
const aheadOf = (point: Vec2, { from, normal }: OpenEdge) =>
  (point[0] - from[0]) * normal[0] + (point[1] - from[1]) * normal[1]

/** How far inside an edge the lattice must lie so that no cell crossing the edge touches past it. */
const setbackOf = ([nx, nz]: Vec2) => LATTICE_M * (Math.abs(nx) + Math.abs(nz))

/**
 * Every wall line of the outline that faces the open side, with the level strip before it (`apron`)
 * and the same strip carried a lattice cell into the house (`bay`): the ground turns from the roof
 * to the apron inside the wall, never across the door. `lane` is the bay carried on out to `farM`:
 * no earth is heaped in it, so the open side looks out and not into a bank.
 */
function openEdges(outline: Vec2[], direction: Vec2, apronM: number, farM: number): OpenEdge[] {
  return outline.flatMap((from, index): OpenEdge[] => {
    const to = outline[(index + 1) % outline.length] as Vec2
    const lengthM = Math.hypot(to[0] - from[0], to[1] - from[1])
    if (lengthM < 1e-6) return []
    let normal: Vec2 = [(to[1] - from[1]) / lengthM, -(to[0] - from[0]) / lengthM]
    const mid: Vec2 = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]
    if (pointInPolygon([mid[0] + normal[0] * 0.01, mid[1] + normal[1] * 0.01], outline))
      normal = [-normal[0], -normal[1]]
    if (normal[0] * direction[0] + normal[1] * direction[1] < OPEN_COS) return []
    const strip = (nearM: number, outM: number): Vec2[] => [
      [from[0] + normal[0] * nearM, from[1] + normal[1] * nearM],
      [to[0] + normal[0] * nearM, to[1] + normal[1] * nearM],
      [to[0] + normal[0] * outM, to[1] + normal[1] * outM],
      [from[0] + normal[0] * outM, from[1] + normal[1] * outM],
    ]
    const insideM = -setbackOf(normal) + 1e-6
    return [
      {
        from,
        to,
        normal,
        lengthM,
        apron: strip(0, apronM),
        bay: strip(insideM, apronM),
        lane: strip(insideM, farM),
      },
    ]
  })
}

/** Whether a point lies far enough inside every wall for the earth on the roof to stand there. */
function overRoof(point: Vec2, outline: Vec2[]): boolean {
  if (!pointInPolygon(point, outline)) return false
  return outline.every((from, index) => {
    const to = outline[(index + 1) % outline.length] as Vec2
    const length = Math.hypot(to[0] - from[0], to[1] - from[1])
    if (length < 1e-6) return true
    const along: Vec2 = [(to[0] - from[0]) / length, (to[1] - from[1]) / length]
    const [dx, dz] = [point[0] - from[0], point[1] - from[1]]
    const t = Math.max(0, Math.min(length, dx * along[0] + dz * along[1]))
    const distance = Math.hypot(dx - along[0] * t, dz - along[1] * t)
    return distance >= setbackOf([along[1], -along[0]]) - 1e-6
  })
}

/**
 * `seat_house` with `earth_sheltered`: the house in a hill of its own. The base stands on the ground
 * before the open side; earth is heaped over the highest part of the building and falls to the
 * ground that was there in one smooth berm, all of it inside the property. What stands open is a
 * level strip before the walls that face the open side.
 */
export function shelterHouse(nodes: SceneNodes, input: SeatInput) {
  for (const key of ['wallM', 'exactWall', 'retainM', 'areawayM', 'terraceRiserM'] as const)
    if (input[key] !== undefined)
      refuse(
        'invalid_input',
        `earth_sheltered heaps a smooth berm against the house; ${key} is not for it.`,
      )
  const { site, field: before } = groundOf(nodes)
  const house = seatLevel(nodes, input.levelId)
  const building = nodes[house.buildingId] as BuildingNode
  const level = nodes[house.levelId] as LevelNode
  const named = building.groundLevelId
  if (named ? named !== level.id : level.level !== 0)
    refuse(
      'invalid_input',
      `${level.name ?? level.id} (${level.id}) is not the ground level of its building${named ? ` (${named} is)` : ''}: a house is seated by the level that stands on the ground.`,
    )
  const top = buildingTopOver(nodes, level.id)
  if (!top)
    refuse(
      'invalid_input',
      `Nothing covers the rooms of ${level.name ?? level.id}: earth needs a ceiling, a flat roof or a roof to lie on. Draw one first.`,
    )
  const outline = house.footprint
  const coverM = input.coverM ?? DEFAULTS.coverM
  const run = input.run ?? DEFAULTS.run
  const apronM = input.apronM ?? SEAT_DEFAULTS.apronM
  const crownPerM = (input.padFallPercent ?? SEAT_DEFAULTS.padFallPercent) / 100
  // The full height is carried past the eaves, so no edge of the roof shows through the berm.
  const eavesM = Math.max(
    0,
    ...top.plan.flatMap(({ outer }) => outer.map((point) => outlineDistance(point, outline))),
  )
  const marginM = Math.max(input.marginM ?? SEAT_DEFAULTS.marginM, eavesM + LATTICE_M)

  const ground = (x: number, z: number) => (before ? heightAt(before, x, z) : 0)
  const asked = input.openToward ? pointOf(input.openToward) : downhill(outline, ground)
  if (!(Math.hypot(asked[0], asked[1]) > 1e-6))
    refuse('invalid_input', 'openToward needs a direction: [0, 0] points nowhere.')
  const main = edgeFacing(outline, asked)
  const open = openEdges(outline, main.normal, apronM, LANE_M)
  const inLot = input.scope !== 'context'
  const property = propertyOf(site)
  if (inLot && open.some(({ apron }) => apron.some((point) => !pointInPolygon(point, property))))
    refuse(
      'outside_property',
      'The apron before the open side reaches outside the site polygon; give a shorter apronM or another openToward.',
    )
  if (inLot && outline.some((point) => !pointInPolygon(point, property)))
    refuse('outside_property', 'The house reaches outside the site polygon.')

  const baseM = levelPlaneWorldY(nodes as Record<AnyNodeId, AnyNode>, level.id) ?? 0
  const openGroundM = Math.min(
    ...open.flatMap(({ from, to, normal }) =>
      Array.from({ length: 21 }, (_, i) =>
        ground(
          from[0] + ((to[0] - from[0]) * i) / 20 + normal[0] * 0.5,
          from[1] + ((to[1] - from[1]) * i) / 20 + normal[1] * 0.5,
        ),
      ),
    ),
  )
  const padHeightM = round(input.groundM ?? openGroundM)
  const movedBy = Math.abs(padHeightM - baseM) < 5e-4 ? 0 : round(padHeightM - baseM, 4)
  const roofTopM = top.topM + movedBy
  const crestM = roofTopM + coverM

  const under = groundUnder(outline, ground)
  const bounds = polygonBounds([...outline, ...open.flatMap(({ apron }) => apron)])
  // A smoothstep is half as steep again at its middle as on average.
  const bermOf = (dropM: number) =>
    Math.min(input.reachM ?? Number.POSITIVE_INFINITY, 1.5 * run * dropM)
  const haloM = marginM + Math.min(60, bermOf(crestM - Math.min(under.lowest, padHeightM) + 1))
  requireSampleBudget(bounds, haloM + LATTICE_M)
  const field = editingField(
    site,
    nodes,
    {
      kind: 'polygon',
      polygon: [
        [bounds.minX, bounds.minZ],
        [bounds.maxX, bounds.minZ],
        [bounds.maxX, bounds.maxZ],
        [bounds.minX, bounds.maxZ],
      ],
    },
    haloM + LATTICE_M,
  )
  const samples = fieldSamplesIn(field, {
    minX: bounds.minX - haloM,
    minZ: bounds.minZ - haloM,
    maxX: bounds.maxX + haloM,
    maxZ: bounds.maxZ + haloM,
  }).filter(({ point }) => !inLot || pointInPolygon(point, property))

  /** The ground wanted at a point where `naturalM` lies now. */
  const wanted = (point: Vec2, naturalM: number): number => {
    const toBay = Math.min(...open.map(({ bay }) => beyond(point, bay)))
    if (toBay === 0) return padHeightM
    const signed = outlineDistance(point, outline)
    const lip = LIP.share + (1 - LIP.share) * smooth(toBay / LIP.backM)
    const crown = crownPerM * Math.max(0, Math.min(CROWN_M, -signed)) * smooth(toBay / CROWN_M)
    const full = roofTopM + coverM * lip + crown
    if (overRoof(point, outline)) return Math.max(naturalM, full)
    const past = signed - marginM
    const ahead = Math.max(...open.map((edge) => aheadOf(point, edge)))
    let berm = full
    if (past > 0) {
      // Past the open wall the berm ends in two short arms beside the apron, not in a long cutting.
      const rise = Math.max(0, full - naturalM)
      const drop = rise * (1 - smooth(ahead / Math.max(2 * apronM, 1.5 * SHOULDER_RUN * rise)))
      // The berm ends inside the property: where the line is near, it falls faster to meet it.
      const room = inLot ? past + Math.max(0, -outlineDistance(point, property)) : Infinity
      const length = Math.min(bermOf(rise), room)
      berm = length > 0 ? naturalM + drop * (1 - smooth(past / length)) : naturalM
    }
    // Behind the line of the open walls the earth lies full against the sides of the house; the bank
    // beside the facade is where it turns down to the apron.
    if (ahead <= 0) return Math.max(padHeightM - toBay / run, naturalM, berm)
    const toLane = Math.min(
      ...open.filter((edge) => aheadOf(point, edge) > 0).map(({ lane }) => beyond(point, lane)),
    )
    const heaped = Math.max(naturalM, Math.min(berm, padHeightM + toLane / SHOULDER_RUN))
    return Math.max(padHeightM - toBay / run, Math.min(heaped, padHeightM + toBay / SHOULDER_RUN))
  }

  const heights = new Int16Array(field.heights)
  const cellM2 = field.spacing * field.spacing
  let [cutVolumeM3, fillVolumeM3, changedSamples, farthestChangeM] = [0, 0, 0, 0]
  let sheltered = movedBy === 0
  let stepAtLineM = 0
  for (const { index, point } of samples) {
    const beforeM = (field.heights[index] ?? 0) * field.step
    const nextQ = quantize(field, wanted(point, beforeM))
    const nextM = nextQ * field.step
    if (nextQ === field.heights[index]) continue
    // Earth already over the roof and off the apron is this strategy's own work: the berm it fell
    // away in is the ground now, and heaping it again would only make it wider.
    if (
      Math.abs(nextM - beforeM) > 0.03 &&
      (overRoof(point, outline) || open.some(({ bay }) => beyond(point, bay) === 0))
    )
      sheltered = false
    if (inLot && -outlineDistance(point, property) < field.spacing)
      stepAtLineM = Math.max(stepAtLineM, Math.abs(nextM - beforeM))
    heights[index] = nextQ
    changedSamples++
    farthestChangeM = Math.max(farthestChangeM, beyond(point, outline))
    if (nextM < beforeM) cutVolumeM3 += (beforeM - nextM) * cellM2
    else fillVolumeM3 += (nextM - beforeM) * cellM2
  }
  if (sheltered)
    refuse(
      'no_change',
      'The house already stands in the hill at that height with its open side clear; nothing was written.',
    )

  const write = terrainWriteOutcome(
    site,
    nodes,
    field,
    heights,
    {},
    { create: [], delete: gradeWallsOf(nodes, site, outline) },
  )
  const [x, y, z] = building.position
  const changes: SceneChanges = {
    ...write.changes,
    update: [
      ...(write.changes.update ?? []),
      ...(movedBy !== 0 || !named
        ? [
            {
              id: building.id,
              data: {
                position: [x, round(y + movedBy, 4), z],
                groundLevelId: level.id,
              } as Partial<AnyNode>,
            },
          ]
        : []),
    ],
  }
  const { stepsResolved, stepsUnmet } = resolveFlights(nodes, changes, building.id)
  // Away from the walls and the line of the facade: there the slope read is the turn of one cell.
  const heaped = { ...field, heights }
  const steepestDeg =
    (Math.max(
      0,
      ...samples.flatMap(({ point }) =>
        outlineDistance(point, outline) > 2 * LATTICE_M &&
        open.every((edge) => Math.abs(aheadOf(point, edge)) > 2 * LATTICE_M)
          ? [slopeAt(heaped, point[0], point[1])]
          : [],
      ),
    ) *
      180) /
    Math.PI
  const unmet = [...stepsUnmet]
  const { warning } = write.result as { warning?: string }
  if (warning) unmet.push(warning)
  if (!top.roofed)
    unmet.push(
      `Only a ceiling closes the rooms, and a ceiling is not drawn from above: the strip of it behind the open wall, up to ${LATTICE_M} m deep where the ground turns down, shows the room. Cap the house with create_roof (roofType flat), then seat it again.`,
    )
  if (stepAtLineM > 0.1)
    unmet.push(
      `The open side stands ${stepAtLineM.toFixed(2)} m off the ground at the property line: the ground steps there.`,
    )
  if (steepestDeg > 45)
    unmet.push(
      `Outside the house the earth stands at up to ${steepestDeg.toFixed(0)} degrees: there is not the room for a gentler berm. A flat, lower roof, a smaller coverM or scope context gives it.`,
    )
  const facts = {
    strategy: 'earth_sheltered' as const,
    levelId: level.id,
    buildingId: building.id,
    groundAtWallsM: padHeightM,
    padEdgeM: padHeightM,
    movedBuildingByM: movedBy,
    groundUnderHouseM: {
      lowest: round(under.lowest),
      highest: round(under.highest),
      mean: round(under.mean),
    },
    cutVolumeM3: round(cutVolumeM3, 1),
    fillVolumeM3: round(fillVolumeM3, 1),
    netM3: round(cutVolumeM3 - fillVolumeM3, 1),
    changedSamples,
    steepestSampledSlopeDeg: round(steepestDeg, 1),
    ...(stepsResolved.length ? { stepsResolved } : {}),
    sampling: samplingOf(field, 'field_samples_in_area', samples.length),
  }
  const settled = (after: SceneNodes) => {
    const { seated, after: read } = seatedFacts(after, building.id, level.id)
    const settledSite = after[site.id]
    const cover = earthOverStorey(
      after as Record<string, AnyNode>,
      level.id,
      settledSite?.type === 'site' ? persistedTerrainFieldOf(settledSite, after) : null,
    )
    const footprint = areaOf([{ outer: outline, holes: [] }])
    const coveredShare = round(areaOf(intersection(cover, outline)) / footprint)
    const openWallsM = open.reduce((sum, edge) => sum + edge.lengthM, 0)
    // Before each open wall one lattice cell of roof is the lip the earth comes down behind.
    const lipShare = open.reduce(
      (sum, edge) => sum + (edge.lengthM * setbackOf(edge.normal)) / footprint,
      0,
    )
    return {
      ...facts,
      floorM: seated?.floorM.max ?? padHeightM,
      earthSheltered: {
        coverM,
        roofTopM: round(roofTopM),
        crestM: round(crestM + crownPerM * CROWN_M),
        openSide: main.normal.map((value) => round(value) || 0),
        openWallsM: round(openWallsM),
        apron: [main.from, main.to]
          .concat(
            [main.to, main.from].map(
              ([px, pz]): Vec2 => [px + main.normal[0] * apronM, pz + main.normal[1] * apronM],
            ),
          )
          .map(([px, pz]) => [round(px), round(pz)]),
        coveredShare,
        bermReachM: round(farthestChangeM, 1),
      },
      unmet: [
        ...unmet,
        ...(coveredShare < 0.9 - lipShare
          ? [
              `The ground passes over ${(coveredShare * 100).toFixed(0)} % of the roof only: a room with no ceiling, or a part standing higher than the rest, keeps it open there.`,
            ]
          : []),
        ...(seated?.doors ?? [])
          .filter((door) => door.stepM < -0.02)
          .map(
            (door) =>
              `${door.doorId} is under ${(-door.stepM).toFixed(2)} m of earth: move it to the open side or take it out.`,
          ),
        ...(seated?.walls ?? []).flatMap((wall) =>
          wall.windows
            .filter((window) => window.underGroundM > 0.02)
            .map(
              (window) =>
                `${window.windowId} has earth ${window.underGroundM.toFixed(2)} m over its sill: move it to the open side or take it out.`,
            ),
        ),
      ],
      // The ground over the floor is what was asked for: coveredShare says how much of it is.
      after: {
        ...read,
        open: read.open.filter(
          (finding) => finding.code !== 'ground_over_floor' || coveredShare === 0,
        ),
      },
    }
  }
  return {
    result: settled(applySceneChanges(nodes, changes) as SceneNodes),
    changes,
    afterReconcile: (after: SceneNodes) => ({ result: settled(after) }),
  }
}
