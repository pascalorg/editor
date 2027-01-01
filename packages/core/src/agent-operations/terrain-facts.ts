import { floorSlabsOf } from '../lib/grade-standing'
import { isSiteFlatwork } from '../lib/site-flatwork'
import { terrainBreakFacts } from '../lib/terrain-break-observed'
import { terrainBreaksOf } from '../lib/terrain-break-query'
import { heightAt, slopeAt } from '../lib/terrain-field'
import { persistedTerrainFieldOf } from '../lib/terrain-source-persisted'
import { queryNodes } from '../runtime/node-queries'
import type {
  AnyNode,
  AnyNodeId,
  BuildingNode,
  RampNode,
  SiteNode,
  SlabNode,
  StairNode,
} from '../schema'
import { MIN_SLAB_THICKNESS } from '../schema/nodes/slab'
import { pointInPolygon as onOrInPolygon } from '../services/plan-geometry'
import { levelPlaneWorldY } from '../services/storey'
import { pointInPolygon as inPolygon } from '../systems/slab/slab-support'
import { coastalFacts } from './terrain-coastal-facts'
import { floorFindings, houseFacts } from './terrain-facts-house'
import {
  type Frame,
  floorTopOf,
  frameOf,
  type Ground,
  groundLevel,
  rangeOf,
  round,
} from './terrain-facts-reading'
import { rampGroundFacts, stepsFacts, surfaceFacts } from './terrain-facts-surfaces'
import {
  type Pt,
  TERRAIN_FACT_LIMITS,
  type TerrainFacts,
  type TerrainFinding,
  type TerrainSection,
} from './terrain-facts-types'
import type { SceneNodes } from './types'

/** Lot samples at half a metre, coarser on a large lot. */
function lotSamples(site: SiteNode): { points: Pt[]; cellM2: number } {
  const polygon = (site.polygon?.points ?? []) as Pt[]
  if (polygon.length < 3) return { points: [], cellM2: 0 }
  const xs = polygon.map(([x]) => x)
  const zs = polygon.map(([, z]) => z)
  const [minX, maxX] = [Math.min(...xs), Math.max(...xs)]
  const [minZ, maxZ] = [Math.min(...zs), Math.max(...zs)]
  const width = maxX - minX
  const depth = maxZ - minZ
  const step = Math.max(0.5, Math.sqrt((width * depth) / 40_000))
  const points: Pt[] = []
  for (let x = minX + step / 2; x < maxX; x += step)
    for (let z = minZ + step / 2; z < maxZ; z += step)
      if (inPolygon(x, z, polygon)) points.push([x, z])
  return { points, cellM2: step * step }
}

function sectionOf(
  from: Pt,
  to: Pt,
  ground: Ground,
  nodes: SceneNodes,
  houses: { frame: Frame; plane: number; floors: SlabNode[] }[],
): TerrainSection {
  const length = Math.hypot(to[0] - from[0], to[1] - from[1])
  const count = Math.max(1, Math.min(2000, Math.ceil(length / 0.25)))
  const at = (i: number): Pt => [
    from[0] + ((to[0] - from[0]) * i) / count,
    from[1] + ((to[1] - from[1]) * i) / count,
  ]
  const heights = Array.from({ length: count + 1 }, (_, i) => ground(...at(i)))
  // Keep the breakpoints: a station whose height the line through its kept neighbours misses by 2 cm.
  const keep = new Set<number>([0, count])
  const simplify = (a: number, b: number) => {
    let worst = 0
    let index = -1
    for (let i = a + 1; i < b; i++) {
      const line =
        (heights[a] as number) +
        (((heights[b] as number) - (heights[a] as number)) * (i - a)) / (b - a)
      const miss = Math.abs((heights[i] as number) - line)
      if (miss > worst) {
        worst = miss
        index = i
      }
    }
    if (index >= 0 && worst > 0.02) {
      keep.add(index)
      simplify(a, index)
      simplify(index, b)
    }
  }
  simplify(0, count)
  const floors: TerrainSection['floors'] = []
  for (const { frame, plane, floors: slabs } of houses)
    for (const slab of slabs) {
      let start = -1
      const gaps: number[] = []
      const close = (end: number) => {
        if (start < 0) return
        floors.push({
          slabId: slab.id,
          fromM: round((length * start) / count),
          toM: round((length * end) / count),
          topM: round(plane + floorTopOf(nodes, slab)),
          overGroundM: rangeOf(gaps),
        })
        start = -1
        gaps.length = 0
      }
      for (let i = 0; i <= count; i++) {
        const [x, z] = frame.toLocal(...at(i))
        if (onOrInPolygon([x, z], slab.polygon)) {
          if (start < 0) start = i
          gaps.push(plane + floorTopOf(nodes, slab) - (heights[i] as number))
        } else close(i - 1)
      }
      close(count)
    }
  return {
    from,
    to,
    lengthM: round(length),
    ground: [...keep]
      .sort((a, b) => a - b)
      .map((i) => ({ sM: round((length * i) / count), groundM: round(heights[i] as number) })),
    floors,
  }
}

/**
 * A house against a face: the least distance from the corners and mid-sides of its ground floor
 * to the face's line, and whether the ground the house stands on is the higher or the lower of
 * the two beside the face there. `null` beyond 10 m, and for a face the house's own floor covers
 * (the face that holds the ground against a house backed into a slope).
 */
function houseAtFace(
  building: BuildingNode,
  line: Pt[],
  ground: Ground,
  nodes: SceneNodes,
): { standsAt: 'top' | 'foot'; distanceM: number } | null {
  const record = nodes as Record<AnyNodeId, AnyNode>
  const frame = frameOf(building)
  const level = groundLevel(record, building)
  if (!frame || !level) return null
  let best: { distance: number; from: Pt; to: Pt } | null = null
  for (const slab of floorSlabsOf(record, level)) {
    const points = slab.polygon.flatMap((corner, i) => {
      const next = slab.polygon[(i + 1) % slab.polygon.length] as Pt
      return [corner as Pt, [(corner[0] + next[0]) / 2, (corner[1] + next[1]) / 2] as Pt]
    })
    for (const local of points) {
      const from = frame.toSite(local[0], local[1])
      for (let i = 0; i + 1 < line.length; i++) {
        const [ax, az] = line[i] as Pt
        const [bx, bz] = line[i + 1] as Pt
        const dx = bx - ax
        const dz = bz - az
        const lengthSq = dx * dx + dz * dz
        const t = lengthSq
          ? Math.max(0, Math.min(1, ((from[0] - ax) * dx + (from[1] - az) * dz) / lengthSq))
          : 0
        const to: Pt = [ax + dx * t, az + dz * t]
        const distance = Math.hypot(from[0] - to[0], from[1] - to[1])
        if (!best || distance < best.distance) best = { distance, from, to }
      }
    }
  }
  if (!best || best.distance > 10 || best.distance < 0.25) return null
  // The ground 0.3 m each side of the face, along the way from the house to it.
  const way: Pt = [
    (best.to[0] - best.from[0]) / best.distance,
    (best.to[1] - best.from[1]) / best.distance,
  ]
  const near = ground(best.to[0] - way[0] * 0.3, best.to[1] - way[1] * 0.3)
  const far = ground(best.to[0] + way[0] * 0.3, best.to[1] + way[1] * 0.3)
  if (Math.abs(near - far) < 0.3) return null
  return { standsAt: near > far ? 'top' : 'foot', distanceM: round(best.distance) }
}

const FLAT_NOTE =
  'No relief is shaped on this site: the ground is the flat datum plane at y = 0, and every fact here is measured against it.'

export type TerrainFactsOptions = { section?: { from: Pt; to: Pt }; waterLevelM?: number }

/** `null` for a scene with no single site: there is no ground to measure against. */
export function terrainFacts(
  nodes: SceneNodes,
  options: TerrainFactsOptions = {},
): TerrainFacts | null {
  const sites = queryNodes<SiteNode>(nodes, { type: 'site' })
  const site = sites[0]
  if (sites.length !== 1 || !site) return null
  const field = persistedTerrainFieldOf(site, nodes)
  const ground: Ground = (x, z) => (field ? heightAt(field, x, z) : 0)
  const L = TERRAIN_FACT_LIMITS
  const record = nodes as Record<AnyNodeId, AnyNode>

  const buildings = queryNodes<BuildingNode>(nodes, { type: 'building' })
  const houses = buildings.flatMap((building) => {
    const facts = houseFacts(building, site, ground, nodes)
    return facts ? [facts] : []
  })
  const doors = houses.flatMap((house) => house.doors)
  const surfaces = queryNodes<SlabNode>(nodes, { type: 'slab' }).flatMap((node) => {
    if (!isSiteFlatwork(node)) return []
    const facts = surfaceFacts(node, field, ground, nodes)
    return facts ? [facts] : []
  })
  const steps = queryNodes<StairNode>(nodes, { type: 'stair' }).flatMap((node) => {
    if (node.toLevelId) return []
    const facts = stepsFacts(node, ground, nodes, doors)
    return facts ? [facts] : []
  })
  for (const flight of steps) {
    const door = doors.find((each) => each.doorId === flight.doorId)
    if (door && !door.servedBy) door.servedBy = flight.stairId
  }
  const ramps = queryNodes<RampNode>(nodes, { type: 'ramp' }).map((node) =>
    rampGroundFacts(node, ground, nodes),
  )
  const retaining = field
    ? terrainBreaksOf(site, nodes).map((boundary) => {
        const facts = terrainBreakFacts(boundary, field)
        return {
          breakId: boundary.id,
          kind: boundary.kind,
          lengthM: round(facts.lengthM),
          heightM: { min: round(facts.dropMinM), max: round(facts.dropMaxM) },
          houses: buildings.flatMap((building) => {
            const stands = houseAtFace(building, boundary.line as Pt[], ground, nodes)
            return stands ? [{ buildingId: building.id, ...stands }] : []
          }),
        }
      })
    : []

  // The lot: banks no face holds, and the earth moved against the base ground.
  const lot = lotSamples(site)
  let steepestDeg = 0
  let bankM2 = 0
  let cutM3 = 0
  let fillM3 = 0
  const tiles = queryNodes(nodes, { type: 'terrain-tile', parentId: site.id }).length > 0
  const base =
    tiles && site.terrain
      ? persistedTerrainFieldOf({ terrain: site.terrain, polygon: site.polygon })
      : null
  if (field)
    for (const [x, z] of lot.points) {
      const deg = (slopeAt(field, x, z) * 180) / Math.PI
      steepestDeg = Math.max(steepestDeg, deg)
      if (deg > L.bankDeg) bankM2 += lot.cellM2
      if (tiles) {
        const moved = heightAt(field, x, z) - (base ? heightAt(base, x, z) : 0)
        if (moved < 0) cutM3 += -moved * lot.cellM2
        else fillM3 += moved * lot.cellM2
      }
    }

  const open: TerrainFinding[] = []
  const say = (code: TerrainFinding['code'], id: string, value: number, message: string) =>
    open.push({ code, id, value: round(value), message })
  for (const house of houses) {
    open.push(...floorFindings(house, nodes))
    if (house.floorOverGroundM.min < -L.groundOverM)
      say(
        'ground_over_floor',
        house.levelId,
        -house.floorOverGroundM.min,
        `The ground stands up to ${(-house.floorOverGroundM.min).toFixed(2)} m over the floor of ${house.levelId} (floor ${house.floorM.min.toFixed(2)} m, ground up to ${house.groundM.highest.toFixed(2)} m), over ${Math.round(house.groundOverFloorShare * 100)} % of it.`,
      )
    if (house.followingFloorOverBaseM > L.floorLiftM)
      say(
        'floor_lifted_by_ground',
        house.levelId,
        house.followingFloorOverBaseM,
        `The floor of ${house.levelId} rests on the ground and the ground at its walls stands up to ${(house.followingFloorOverBaseM - 0.05).toFixed(2)} m over the level's base (${house.levelBaseM.toFixed(2)} m): the floor follows it to ${(house.levelBaseM + house.followingFloorOverBaseM).toFixed(2)} m, the storey's top does not, and the storey keeps ${house.clearHeightM.toFixed(2)} m of its ${house.storeyHeightM.toFixed(2)} m.`,
      )
    if (house.floorOverGroundM.max > L.floorInAirM && house.floorInAirShare > 0)
      say(
        'floor_in_air',
        house.levelId,
        house.floorOverGroundM.max,
        `The floor of ${house.levelId} stands up to ${house.floorOverGroundM.max.toFixed(2)} m over the ground under it (floor ${house.floorM.max.toFixed(2)} m, ground down to ${house.groundM.lowest.toFixed(2)} m), over ${Math.round(house.floorInAirShare * 100)} % of it.`,
      )
    for (const wall of house.walls)
      if (wall.fallsTowardLengthM >= L.fallTowardLengthM)
        say(
          'ground_falls_to_wall',
          wall.wallId,
          wall.fallAwayPercent.min,
          `The ground climbs from the foot of ${wall.wallId}${wall.side ? ` (${wall.side})` : ''} along ${wall.fallsTowardLengthM.toFixed(1)} m of it, by up to ${(-wall.fallAwayPercent.min).toFixed(1)} % over ${L.fallReachM} m, with no lower line between the wall and that rise: water runs to the wall.`,
        )
    for (const wall of house.walls)
      for (const window of wall.windows)
        if (window.underGroundM > L.groundOverM)
          say(
            'window_below_ground',
            window.windowId,
            window.underGroundM,
            `The ground outside ${window.windowId} stands ${window.underGroundM.toFixed(2)} m over its sill (sill ${window.sillM.toFixed(2)} m, ground ${window.outsideM.toFixed(2)} m).`,
          )
    for (const room of house.roomsAgainstEarth)
      if (room.openingsUnderGround > 0 && room.openingsClear === 0 && !room.declared)
        say(
          'room_light_behind_earth',
          room.zoneId,
          room.earthFrontageM,
          `${room.name} (${room.zoneId}) lies along ${room.earthFrontageM.toFixed(1)} m of wall that holds earth, and each of its ${room.openingsUnderGround} openings to the outside has the ground over its sill: it takes no daylight, and states no artificial light and ventilation.`,
        )
    for (const door of house.doors) {
      if (door.stepM < -L.groundOverM)
        say(
          'door_below_ground',
          door.doorId,
          -door.stepM,
          `The ${door.outside} outside ${door.doorId} stands ${(-door.stepM).toFixed(2)} m over its sill (sill ${door.sillM.toFixed(2)} m, outside ${door.outsideM.toFixed(2)} m).`,
        )
      else if (door.stepM > L.doorStepM && !door.servedBy)
        say(
          'door_above_ground',
          door.doorId,
          door.stepM,
          `${door.doorId} opens ${door.stepM.toFixed(2)} m over the ${door.outside} outside it (sill ${door.sillM.toFixed(2)} m, outside ${door.outsideM.toFixed(2)} m), with no steps or ramp to it.`,
        )
    }
  }
  // A floor stored thinner than a slab can be: its underside stands at or over its top.
  for (const slab of queryNodes<SlabNode>(nodes, { type: 'slab' }))
    if (!isSiteFlatwork(slab) && !slab.recessed && slab.thickness < MIN_SLAB_THICKNESS)
      say(
        'floor_without_thickness',
        slab.id,
        slab.thickness,
        `The floor ${slab.id} is stored ${slab.thickness.toFixed(2)} m thick (top ${slab.elevation.toFixed(2)} m over its level's base, underside ${(slab.elevation - slab.thickness).toFixed(2)} m): a floor is at least ${MIN_SLAB_THICKNESS} m thick.`,
      )
  for (const surface of surfaces) {
    if (surface.overGroundM.max > L.surfaceOffGroundM)
      say(
        'surface_off_ground',
        surface.slabId,
        surface.overGroundM.max,
        `The ${surface.kind} ${surface.slabId} (${surface.mode}) stands up to ${surface.overGroundM.max.toFixed(2)} m over the ground under it.`,
      )
    if (surface.overGroundM.min < -L.groundOverM - 0.03)
      say(
        'surface_under_ground',
        surface.slabId,
        -surface.overGroundM.min,
        `The ground stands up to ${(-surface.overGroundM.min).toFixed(2)} m over the ${surface.kind} ${surface.slabId} (${surface.mode}).`,
      )
    const limit =
      surface.kind === 'driveway' ? L.drivePercent : surface.kind === 'walk' ? L.walkPercent : null
    if (limit !== null && surface.slopePercent.max > limit)
      say(
        'surface_steep',
        surface.slabId,
        surface.slopePercent.max,
        `The ${surface.kind} ${surface.slabId} slopes up to ${surface.slopePercent.max.toFixed(1)} % (mean ${surface.slopePercent.mean.toFixed(1)} %), over the ${limit} % stated here for a ${surface.kind}.`,
      )
  }
  for (const flight of steps) {
    if (Math.abs(flight.footOverGroundM) > L.meetM)
      say(
        'steps_off_ground',
        flight.stairId,
        flight.footOverGroundM,
        `The foot of ${flight.stairId} stands ${Math.abs(flight.footOverGroundM).toFixed(2)} m ${flight.footOverGroundM > 0 ? 'over' : 'under'} the ground (foot ${flight.footM.toFixed(2)} m, ground ${flight.groundAtFootM.toFixed(2)} m).`,
      )
    if (flight.topOverSillM !== undefined && Math.abs(flight.topOverSillM) > L.meetM)
      say(
        'steps_miss_door',
        flight.stairId,
        flight.topOverSillM,
        `The top of ${flight.stairId} stands ${Math.abs(flight.topOverSillM).toFixed(2)} m ${flight.topOverSillM > 0 ? 'over' : 'under'} the sill of ${flight.doorId} (top ${flight.topM.toFixed(2)} m).`,
      )
  }
  for (const ramp of ramps) {
    for (const end of ramp.ends)
      if (Math.abs(end.overGroundM) > L.meetM)
        say(
          'ramp_end_off_ground',
          ramp.rampId,
          end.overGroundM,
          `The end of ${ramp.rampId} at [${end.at[0]}, ${end.at[1]}] stands ${Math.abs(end.overGroundM).toFixed(2)} m ${end.overGroundM > 0 ? 'over' : 'under'} the ground beyond it (end ${end.heightM.toFixed(2)} m, ground ${end.groundBeyondM.toFixed(2)} m).`,
        )
    if (ramp.sides.unheldLengthM >= 1)
      say(
        'ramp_side_unheld',
        ramp.rampId,
        Math.max(ramp.sides.cutMaxM, ramp.sides.fillMaxM),
        `Beside ${ramp.rampId} the ground stands up to ${ramp.sides.cutMaxM.toFixed(2)} m over its surface and up to ${ramp.sides.fillMaxM.toFixed(2)} m under it, along ${ramp.sides.unheldLengthM.toFixed(1)} m of its sides, and its retaining sides are ${ramp.sides.retainingHeightM.toFixed(2)} m high: a face stands there that nothing holds.`,
      )
    if (ramp.maximumSlopePercent > ramp.statedLimitPercent + 1e-6)
      say(
        'ramp_steep',
        ramp.rampId,
        ramp.maximumSlopePercent,
        `${ramp.rampId} reaches ${ramp.maximumSlopePercent.toFixed(1)} %, over its stated ${ramp.statedLimitPercent} %.`,
      )
  }
  for (const face of retaining)
    for (const house of face.houses)
      if (
        house.standsAt === 'top' &&
        house.distanceM < L.dropEdgeM &&
        face.heightM.max >= L.dropHeightM
      )
        say(
          'house_at_drop_edge',
          house.buildingId,
          house.distanceM,
          `${house.buildingId} stands ${house.distanceM.toFixed(2)} m from the top of ${face.breakId} (${face.kind}), a drop of up to ${face.heightM.max.toFixed(2)} m.`,
        )
  if (bankM2 >= L.bankAreaM2)
    say(
      'steep_bank',
      site.id,
      steepestDeg,
      `${bankM2.toFixed(0)} m2 of the lot is ground steeper than ${L.bankDeg} degrees (up to ${steepestDeg.toFixed(0)}) that no wall or face holds.`,
    )
  const coastal = coastalFacts({ nodes, site, field, ground }, lot, options.waterLevelM)
  if (coastal) open.push(...coastal.open)

  const sectionHouses = buildings.flatMap((building) => {
    const frame = frameOf(building)
    const level = groundLevel(record, building)
    const plane = level ? levelPlaneWorldY(record, level.id) : null
    return frame && level && plane !== null
      ? [{ frame, plane, floors: floorSlabsOf(record, level) }]
      : []
  })
  return {
    hasTerrain: field !== null,
    houses,
    surfaces,
    steps,
    ramps,
    retaining,
    banks: { steepestDeg: round(steepestDeg, 1), areaM2: round(bankM2, 1) },
    ...(field && tiles
      ? {
          earthwork: {
            cutM3: round(cutM3, 1),
            fillM3: round(fillM3, 1),
            against: base ? 'base_field' : 'datum',
          },
        }
      : {}),
    ...(coastal ? { coastal: coastal.facts } : {}),
    open,
    limits: L,
    ...(options.section
      ? {
          section: sectionOf(
            options.section.from,
            options.section.to,
            ground,
            nodes,
            sectionHouses,
          ),
        }
      : {}),
    ...(field ? {} : { note: FLAT_NOTE }),
  }
}
