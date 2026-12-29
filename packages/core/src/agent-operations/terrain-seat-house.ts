import { z } from 'zod'
import { isAgentRefusal, refuse } from '../agent-tools/refusal'
import { seatHouseTool } from '../agent-tools/terraforming'
import { floorPlateAtGroundContact } from '../lib/floor-foundation-datum'
import { floorSlabsOf } from '../lib/grade-standing'
import { heightAt } from '../lib/terrain-field'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, BuildingNode, LevelNode } from '../schema'
import {
  DEFAULT_SLAB_ELEVATION,
  DEFAULT_SLAB_THICKNESS,
  MIN_SLAB_THICKNESS,
} from '../schema/nodes/slab'
import { pointInPolygon, polygonBounds, type Vec2 } from '../services/plan-geometry'
import {
  getLevelElevations,
  getLevelFloorToFloorHeight,
  levelPlaneWorldY,
} from '../services/storey'
import { applySceneChanges } from './apply-changes'
import {
  groundUnder,
  MAX_OUTLINE_TESTS,
  requireSampleBudget,
  round,
  seatLevel,
} from './terraforming'
import { shelterHouse } from './terraforming-earth-sheltered'
import { groundOf, parseInput, pointOf } from './terrain'
import { propertyOf } from './terrain-editing'
import { terrainFacts } from './terrain-facts'
import { outlineDistance } from './terrain-grade-geometry'
import { gradeHouse } from './terrain-grade-house'
import {
  type GradeLowLine,
  type LowLineFacts,
  MAX_LOW_LINE_CORNERS,
} from './terrain-grade-low-line'
import { gradeWallsOf } from './terrain-grade-pads'
import { edgeFacing, resolveFlights } from './terrain-steps'
import type { AgentOperation, SceneChanges, SceneNodes } from './types'

const seatInput = z.strictObject(seatHouseTool.input)
export type SeatInput = z.infer<typeof seatInput>

export const SEAT_DEFAULTS = { marginM: 1, padFallPercent: 5, apronM: 3 } as const

/**
 * The low line a seated house gets round its high side: a level bottom a lattice cell and a half
 * wide, 15 cm under the pad's edge at its summit, falling 1 % along its length to where it comes
 * out; before held ground it stands a metre
 * off the face, 0.25 m under the ground, and the ground falls 8 % from the face to it.
 */
const LOW_LINE: GradeLowLine = {
  widthM: 0.75,
  fallPerM: 0.01,
  underPadM: 0.15,
  offM: 1,
  depthM: 0.25,
  faceFallPerM: 0.08,
  daylightM: 8,
}

/** What the terrain facts say of a house as it stands in `after`, in the form a seating answers. */
export function seatedFacts(after: SceneNodes, buildingId: string, levelId: string) {
  // A copy of the record: what a host remembers against its own is not this operation's to trust.
  const read = terrainFacts({ ...after })
  const seated = read?.houses.find((each) => each.buildingId === buildingId)
  const ofLevel = (finding: { code: string; id: string }) => {
    const zone = after[finding.id as AnyNodeId]
    return (
      (finding.code === 'floor_split' || finding.code === 'room_without_floor') &&
      zone?.type === 'zone' &&
      zone.parentId === levelId
    )
  }
  const about = new Set<string>([
    levelId,
    ...(seated?.walls.map((wall) => wall.wallId) ?? []),
    ...(seated?.doors.map((door) => door.doorId) ?? []),
  ])
  return {
    seated,
    after: {
      floorOverGroundM: seated?.floorOverGroundM ?? { min: 0, max: 0 },
      clearHeightM: seated?.clearHeightM ?? 0,
      doors: (seated?.doors ?? []).map((door) => ({
        doorId: door.doorId,
        levelId: door.levelId,
        stepM: door.stepM,
        outside: door.outside,
      })),
      open: (read?.open ?? []).filter((finding) => about.has(finding.id) || ofLevel(finding)),
    },
  }
}

/**
 * `seat_house`: the height a house's ground level stands at against the ground under it, the
 * building moved to it, the ground graded to meet it. The ground at the walls is brought to the
 * level's base, as it lies on a flat site: a floor that rests on the ground then stands where it
 * was drawn and the storey keeps its height. The grading is grade_around_house's (`gradeHouse`)
 * with a pad that falls away from the walls; where the base goes is what this adds.
 */
export const seatHouse: AgentOperation<z.infer<typeof seatInput>> = (nodes, raw) => {
  const input = parseInput(seatInput, raw)
  if (input.strategy === 'earth_sheltered') return shelterHouse(nodes, input)
  if (input.coverM !== undefined)
    refuse('invalid_input', 'coverM is for the earth_sheltered strategy.')
  const hillside = input.strategy === 'hillside'
  if (input.strategy !== undefined && input.groundM !== undefined && !hillside)
    refuse(
      'invalid_input',
      'Give a strategy or groundM, not both (hillside alone takes groundM, as the height of its base).',
    )
  if (input.exactWall && !input.wallM) refuse('invalid_input', 'An exact wall needs wallM above 0.')
  if (hillside && (input.wallM !== undefined || input.exactWall))
    refuse(
      'invalid_input',
      'hillside holds the ground with its own face (retainM, areawayM); wallM and exactWall are not for it.',
    )
  if (!hillside && (input.retainM !== undefined || input.areawayM !== undefined))
    refuse('invalid_input', 'retainM and areawayM are for the hillside strategy.')
  const record = nodes as Record<AnyNodeId, AnyNode>
  const { site, field } = groundOf(nodes)
  const house = seatLevel(nodes, input.levelId)
  const building = nodes[house.buildingId] as BuildingNode
  const level = nodes[house.levelId] as LevelNode
  const named = building.groundLevelId
  if (named ? named !== level.id : level.level !== 0)
    refuse(
      'invalid_input',
      `${level.name ?? level.id} (${level.id}) is not the ground level of its building${named ? ` (${named} is)` : ''}: a house is seated by the level that stands on the ground.`,
    )
  const marginM = input.marginM ?? SEAT_DEFAULTS.marginM
  const strategy = hillside
    ? 'hillside'
    : input.groundM !== undefined
      ? 'ground'
      : (input.strategy ?? 'balance')
  if (strategy === 'walk_out' && input.exactWall)
    refuse(
      'invalid_input',
      'A walk-out keeps the natural slope beside the house; exactWall is not for it.',
    )
  // A terrain break holds one height on its numeric side: inside an exact wall the pad is level.
  const padFallPerM = input.exactWall
    ? 0
    : (input.padFallPercent ?? SEAT_DEFAULTS.padFallPercent) / 100
  const ground = (x: number, z: number) => (field ? heightAt(field, x, z) : 0)
  // The grading's extent, counted before it or its balance runs: the outline, the pad, the reach.
  requireSampleBudget(
    polygonBounds(house.footprint),
    marginM + (input.reachM ?? 15) + (input.apronM ?? SEAT_DEFAULTS.apronM) + 0.5,
  )
  // Every sample is measured against every side of the outline, and the balance grades up to
  // fifteen times: the product is bounded before any of it runs.
  {
    const bounds = polygonBounds(house.footprint)
    const reach = marginM + (input.reachM ?? 15) + (input.apronM ?? SEAT_DEFAULTS.apronM) + 0.5
    const samples =
      (Math.ceil((bounds.maxX - bounds.minX + 2 * reach) / 0.5) + 2) *
      (Math.ceil((bounds.maxZ - bounds.minZ + 2 * reach) / 0.5) + 2)
    if (house.footprint.length * samples > MAX_OUTLINE_TESTS)
      refuse(
        'sampling_limit',
        `The outline of the house has ${house.footprint.length} corners: with the ${samples.toLocaleString('en-US')} terrain samples of this edit that is more than ${MAX_OUTLINE_TESTS.toLocaleString('en-US')} point-against-side tests. Seat a house with a simpler floor outline, or give a shorter reachM.`,
      )
  }
  const under = groundUnder(house.footprint, ground)
  const baseM = levelPlaneWorldY(record, level.id) ?? 0
  const edgeDropM = padFallPerM * marginM

  // A walk-out: the level under the ground level opens on the ground at the low side.
  const elevations = getLevelElevations(record)
  const lower =
    strategy === 'walk_out'
      ? queryNodes<LevelNode>(nodes, { type: 'level' })
          .filter(
            (each) =>
              elevations.get(each.id)?.buildingId === building.id && each.level < level.level,
          )
          .sort((a, b) => b.level - a.level)[0]
      : undefined
  if (strategy === 'walk_out' && !lower)
    refuse(
      'invalid_input',
      `A walk-out needs a level under ${level.name ?? level.id}: the one that opens on the ground at the low side.`,
    )
  const storeyBelowM = lower ? baseM - (levelPlaneWorldY(record, lower.id) ?? baseM) : 0
  const open = lower
    ? edgeFacing(
        house.footprint,
        input.openToward
          ? pointOf(input.openToward)
          : (() => {
              // Downhill: against the ground's rise across the footprint.
              const bounds = polygonBounds(house.footprint)
              const dx =
                ground(bounds.maxX, (bounds.minZ + bounds.maxZ) / 2) -
                ground(bounds.minX, (bounds.minZ + bounds.maxZ) / 2)
              const dz =
                ground((bounds.minX + bounds.maxX) / 2, bounds.maxZ) -
                ground((bounds.minX + bounds.maxX) / 2, bounds.minZ)
              const length = Math.hypot(dx, dz) || 1
              return [-dx / length, -dz / length] as Vec2
            })(),
      )
    : undefined
  const apronM = input.apronM ?? SEAT_DEFAULTS.apronM
  const apronOutline = open
    ? ([
        open.from,
        open.to,
        [open.to[0] + open.normal[0] * apronM, open.to[1] + open.normal[1] * apronM],
        [open.from[0] + open.normal[0] * apronM, open.from[1] + open.normal[1] * apronM],
      ] as Vec2[])
    : undefined
  // A house backed into the slope: its own face holds the ground, as high as the storey unless less is asked.
  const retain = hillside
    ? {
        atM: input.areawayM ?? 0,
        heightM: input.retainM ?? getLevelFloorToFloorHeight(level.id, record),
      }
    : undefined
  const scopeInside = (points: Vec2[]) =>
    input.scope === 'context' || points.every((point) => pointInPolygon(point, propertyOf(site)))
  if (apronOutline && !scopeInside(apronOutline))
    refuse(
      'outside_property',
      'The apron before the open side reaches outside the site polygon; give a shorter apronM or another openToward.',
    )

  const grading = (padHeightM: number, exactWall: boolean) =>
    gradeHouse(
      nodes,
      {
        scope: input.scope,
        footprint: house.footprint,
        padHeightM,
        marginM,
        run: input.run,
        reachM: input.reachM,
        terraceRiserM: input.terraceRiserM,
        wallM: input.wallM,
        ...(exactWall ? { exactWall: true } : {}),
      },
      {
        padFallPerM,
        replaceWalls: true,
        // A declared wall at the pad's edge is the caller's own answer to the high side.
        ...(input.wallM ? {} : { lowLine: LOW_LINE }),
        ...(retain ? { retain } : {}),
        ...(apronOutline
          ? {
              // The hill is cut back where it stands over the ground level's base and keeps its
              // slope where it does not; the apron stands at the lower level's base.
              cutOnly: true,
              morePads: [{ outline: apronOutline, heightM: padHeightM - storeyBelowM, marginM: 0 }],
            }
          : {}),
      },
    )
  /** Cut minus fill of the grading with the pad at `padHeightM`: falls as the pad rises. */
  const net = (padHeightM: number): number => {
    try {
      const result = grading(padHeightM, false).result as {
        cutVolumeM3: number
        fillVolumeM3: number
      }
      return result.cutVolumeM3 - result.fillVolumeM3
    } catch (error) {
      if (isAgentRefusal(error) && error.code === 'no_change') return 0
      throw error
    }
  }
  const balanced = (): number => {
    let low = under.lowest - 0.5
    let high = under.highest + 0.5
    for (let i = 0; i < 14 && high - low > 0.005; i++) {
      const mid = (low + high) / 2
      if (net(mid) > 0) low = mid
      else high = mid
    }
    return (low + high) / 2
  }
  // The lowest ground along the open side: the lower level's base stands on it.
  const openGroundM = open
    ? Math.min(
        ...Array.from({ length: 21 }, (_, i) =>
          ground(
            open.from[0] + ((open.to[0] - open.from[0]) * i) / 20 + open.normal[0] * 0.5,
            open.from[1] + ((open.to[1] - open.from[1]) * i) / 20 + open.normal[1] * 0.5,
          ),
        ),
      )
    : 0
  // Ground already level under the house at its base: the house is seated, and seating it
  // again by the same rule leaves it where it stands.
  // The ground at the pad's edge, a margin out from the middle of each side of the outline (a
  // point a re-entrant corner brings nearer another wall is on the pad, not at its edge).
  const padEdges = house.footprint.flatMap((from, index) => {
    const to = house.footprint[(index + 1) % house.footprint.length] as Vec2
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1
    const mid: Vec2 = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]
    const out: Vec2 = [(to[1] - from[1]) / length, -(to[0] - from[0]) / length]
    const sign = pointInPolygon([mid[0] + out[0] * 0.05, mid[1] + out[1] * 0.05], house.footprint)
      ? -1
      : 1
    const at: Vec2 = [mid[0] + sign * out[0] * marginM, mid[1] + sign * out[1] * marginM]
    return outlineDistance(at, house.footprint) >= marginM - 0.05 ? [ground(at[0], at[1])] : []
  })
  const seated =
    under.highest - under.lowest < 0.03 &&
    Math.abs(under.lowest - baseM) < 0.08 &&
    (edgeDropM < 0.005 ||
      (padEdges.length > 0 && Math.max(...padEdges) <= baseM - edgeDropM + 0.02) ||
      // Backed into the slope already: the face that holds the ground is there.
      (hillside && gradeWallsOf(nodes, site, house.footprint).length > 0))
  const wanted =
    strategy === 'ground' || (hillside && input.groundM !== undefined)
      ? (input.groundM as number)
      : (strategy === 'fill' || strategy === 'cut' || strategy === 'balance' || hillside) && seated
        ? baseM
        : strategy === 'fill'
          ? under.highest + edgeDropM
          : strategy === 'cut' || hillside
            ? under.lowest + edgeDropM
            : strategy === 'keep'
              ? baseM
              : strategy === 'walk_out'
                ? openGroundM + storeyBelowM
                : // Level ground has nothing to balance: the pad's edge stands on it, as fill does,
                  // so the fall of the pad is a rise to the walls and not a hollow round the house.
                  under.highest - under.lowest < 0.03
                  ? under.highest + edgeDropM
                  : balanced()
  // A balance within 3 cm of where the house stands is not worth moving it for.
  const padHeightM = round(
    strategy === 'balance' && Math.abs(wanted - baseM) < 0.03 ? baseM : wanted,
  )
  const movedBy = Math.abs(padHeightM - baseM) < 5e-4 ? 0 : round(padHeightM - baseM, 4)

  let graded: ReturnType<typeof grading> | undefined
  try {
    graded = grading(padHeightM, input.exactWall === true)
  } catch (error) {
    if (!(isAgentRefusal(error) && error.code === 'no_change')) throw error
  }
  const [x, y, z] = building.position
  const seats: { id: string; data: Partial<AnyNode> }[] =
    movedBy !== 0 || (strategy !== 'keep' && !named)
      ? [
          {
            id: building.id,
            data: {
              position: [x, round(y + movedBy, 4), z],
              groundLevelId: level.id,
            } as Partial<AnyNode>,
          },
        ]
      : []
  // A floor the ground lifted before a level was put under it no longer follows the ground: it
  // kept the lift. Seated, it goes back on the base of its level, where a floor is drawn.
  // A plate a scene stored thinner than a slab can be takes a slab's thickness, whatever the strategy.
  const putBack = floorSlabsOf(record, level).filter(
    (slab) =>
      slab.plateRole === 'base' &&
      slab.floorHeight === undefined &&
      slab.referenceFloorElevation === undefined &&
      !floorPlateAtGroundContact(nodes as Record<string, AnyNode>, slab) &&
      (slab.thickness < MIN_SLAB_THICKNESS ||
        (strategy !== 'keep' && Math.abs(slab.elevation - DEFAULT_SLAB_ELEVATION) > 0.01)),
  )
  for (const slab of putBack)
    seats.push({
      id: slab.id,
      data: {
        elevation: strategy === 'keep' ? slab.elevation : DEFAULT_SLAB_ELEVATION,
        ...(slab.thickness < MIN_SLAB_THICKNESS ? { thickness: DEFAULT_SLAB_THICKNESS } : {}),
      } as Partial<AnyNode>,
    })
  // A regrading that moves a few samples by a centimetre is the lattice, not a change.
  const regraded =
    graded &&
    ((graded.result as { cutVolumeM3: number }).cutVolumeM3 +
      (graded.result as { fillVolumeM3: number }).fillVolumeM3 >=
      0.25 ||
      // A face is a change unless the one it replaces is the same face.
      (graded.changes?.create ?? []).some(({ node }) => {
        if (node.type !== 'terrain-break') return false
        const replaced = (graded?.changes?.delete ?? []).map((id) => nodes[id])
        return !replaced.some(
          (old) =>
            old?.type === 'terrain-break' &&
            old.left === node.left &&
            JSON.stringify(old.line) === JSON.stringify(node.line),
        )
      }) ||
      (graded.changes?.delete?.length ?? 0) >
        (graded.changes?.create ?? []).filter(({ node }) => node.type === 'terrain-break').length)
  if (!regraded) graded = undefined
  if (!graded && !seats.length)
    refuse(
      'no_change',
      'The house already stands at that height and no terrain sample would move; nothing was written.',
    )
  const changes: SceneChanges = {
    ...(graded?.changes ?? {}),
    update: [...(graded?.changes?.update ?? []), ...seats],
  }
  const { stepsResolved, stepsUnmet } = resolveFlights(nodes, changes, building.id)
  const result = (graded?.result ?? {}) as Record<string, unknown>
  const daylight = result.daylight as
    | { reached: boolean; farthestChangeM: number; outsideLotM2: number; outsideLotMaxM?: number }
    | undefined
  // What the grading could not do, said: the property line and the reach bound it.
  const unmet: string[] = []
  if (daylight && daylight.outsideLotM2 > 0)
    unmet.push(
      `The batter wanted ${daylight.outsideLotM2.toFixed(0)} m2 beyond the property and stopped at its line: the ground steps up to ${(daylight.outsideLotMaxM ?? 0).toFixed(2)} m there.`,
    )
  if (open && padHeightM - under.highest > 0.2)
    unmet.push(
      `The ground falls ${(under.highest - under.lowest).toFixed(2)} m across the house, less than the ${storeyBelowM.toFixed(2)} m between the two levels: the base of the ground level stands ${(padHeightM - under.highest).toFixed(2)} m over the highest ground under the house, and on that side the ground does not reach it.`,
    )
  if (daylight && !daylight.reached)
    unmet.push(
      `The batter did not meet the ground within reachM (${(input.reachM ?? 15).toFixed(0)} m): a face stands where it stopped.`,
    )
  const lowLine = result.lowLine as LowLineFacts | undefined
  if (!input.wallM && house.footprint.length > MAX_LOW_LINE_CORNERS)
    unmet.push(
      `The outline of the house has ${house.footprint.length} corners, over the ${MAX_LOW_LINE_CORNERS} a low line is solved round: none was made, and the ground may run to the walls on the high side.`,
    )
  if (seated && (strategy === 'cut' || strategy === 'fill' || hillside) && graded)
    unmet.push(
      `The ground under the house already lay level at the base of its ground level (${baseM.toFixed(2)} m), as an earlier seating leaves it: the base is kept there and the ground is graded from where it lies now. The slope that was there before that seating is not known to this one.`,
    )
  if (lowLine?.closed)
    unmet.push(
      'The ground stands over the base of the house on every side: the low line round it has nowhere to run to, and water stands in it unless a drain takes it.',
    )
  else if (lowLine && lowLine.blindEnds > 0)
    unmet.push(
      `The low line round the high side did not come out on lower ground within ${LOW_LINE.daylightM} m at ${lowLine.blindEnds} of its ends: water stands there.`,
    )
  const facts = {
    strategy,
    levelId: level.id,
    buildingId: building.id,
    groundAtWallsM: padHeightM,
    movedBuildingByM: movedBy,
    padEdgeM: round(padHeightM - padFallPerM * marginM),
    groundUnderHouseM: {
      lowest: round(under.lowest),
      highest: round(under.highest),
      mean: round(under.mean),
    },
    cutVolumeM3: (result.cutVolumeM3 as number | undefined) ?? 0,
    fillVolumeM3: (result.fillVolumeM3 as number | undefined) ?? 0,
    netM3: (result.netM3 as number | undefined) ?? 0,
    changedSamples: (result.changedSamples as number | undefined) ?? 0,
    ...(graded
      ? {
          batterSlopeDeg: result.batterSlopeDeg,
          steepestSampledSlopeDeg: result.steepestSampledSlopeDeg,
          daylight: daylight
            ? {
                reached: daylight.reached,
                farthestChangeM: daylight.farthestChangeM,
                outsideLotM2: daylight.outsideLotM2,
              }
            : undefined,
          ...(result.wall ? { wall: result.wall } : {}),
          ...(result.terraces ? { terraces: result.terraces } : {}),
          sampling: result.sampling,
        }
      : {}),
    ...(lowLine
      ? {
          lowLine: {
            lengthM: round(lowLine.lengthM, 1),
            summitM: round(lowLine.summitM),
            lowestM: round(lowLine.lowestM),
            deepestCutM: round(lowLine.deepestCutM),
            outlets: lowLine.outlets,
          },
        }
      : {}),
    ...(retain
      ? {
          hillside: {
            retainM: round(retain.heightM),
            areawayM: retain.atM,
            ...(result.face ? { faceBreakId: (result.face as { breakId: string }).breakId } : {}),
          },
        }
      : {}),
    ...(open && lower
      ? {
          walkOut: {
            lowerLevelId: lower.id,
            lowerBaseM: round(padHeightM - storeyBelowM),
            openSide: [round(open.normal[0]), round(open.normal[1])],
            fallAcrossHouseM: round(under.highest - under.lowest),
            storeyBelowM: round(storeyBelowM),
            apron: apronOutline?.map(([px, pz]) => [round(px), round(pz)]),
          },
        }
      : {}),
    ...(putBack.length ? { floorsPutBack: putBack.map((slab) => slab.id) } : {}),
    ...(stepsResolved.length ? { stepsResolved } : {}),
    unmet: [...unmet, ...stepsUnmet],
  }
  /** The house as it stands once the scene has settled: a floor that follows the ground has moved. */
  const settled = (after: SceneNodes) => {
    const { seated, after: read } = seatedFacts(after, building.id, level.id)
    // A level under the one seated, its door under the ground: this strategy did not open it.
    const buried = (seated?.doors ?? []).filter(
      (door) => door.levelId !== level.id && door.stepM < -0.02 && strategy !== 'walk_out',
    )
    return {
      ...facts,
      unmet: [
        ...facts.unmet,
        ...buried.map(
          (door) =>
            `${door.doorId}, on the level under ${level.name ?? level.id}, has the ground ${(-door.stepM).toFixed(2)} m over its sill: this strategy seats the ground level and leaves the level under it in the ground; walk_out stands that level on the low ground.`,
        ),
      ],
      floorM: seated?.floorM.max ?? padHeightM,
      after: read,
    }
  }
  return {
    result: settled(applySceneChanges(nodes, changes) as SceneNodes),
    changes,
    afterReconcile: (after) => ({ result: settled(after) }),
  }
}
