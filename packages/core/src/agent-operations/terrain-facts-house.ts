import { stretchesAlongWall } from '../building/zone-wall-stretches'
import { floorSlabsOf, levelGradeStanding } from '../lib/grade-standing'
import { wallSupportForNodes } from '../lib/opening-floor-datum'
import { roomFloorElevation } from '../lib/room-floor-elevation'
import { slabTerrainHeightAt } from '../lib/slab-terrain'
import { queryNodes } from '../runtime/node-queries'
import type {
  AnyNode,
  AnyNodeId,
  BuildingNode,
  DoorNode,
  LevelNode,
  SiteNode,
  SlabNode,
  ZoneNode,
} from '../schema'
import {
  isNativeDoor,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
} from '../schema/element-base-kinds'
import {
  getLevelElevations,
  getLevelFloorToFloorHeight,
  levelPlaneWorldY,
} from '../services/storey'
import { pointInPolygon as inPolygon } from '../systems/slab/slab-support'
import { getWallCurveFrameAt, getWallCurveLength } from '../systems/wall/wall-curve'
import { getWallFaceOffsets } from '../systems/wall/wall-frame'
import {
  type Exterior,
  exteriorWalls,
  type Frame,
  floorlessRooms,
  floorTopOf,
  followsGround,
  frameOf,
  type Ground,
  groundLevel,
  inOrNear,
  insideOf,
  insideSide,
  lotSides,
  polygonSamples,
  rangeOf,
  round,
  sillOf,
} from './terrain-facts-reading'
import {
  type DoorGroundFacts,
  type HouseGroundFacts,
  type Pt,
  TERRAIN_FACT_LIMITS,
  type TerrainFinding,
  type WallGroundFacts,
} from './terrain-facts-types'
import type { SceneNodes } from './types'

function wallFacts(
  { wall, outward }: Exterior,
  frame: Frame,
  floorM: number,
  ground: Ground,
  nodes: SceneNodes,
  sideOf: ReturnType<typeof lotSides>,
  floors: SlabNode[],
  plane: number,
  storeyHeightM: number,
): WallGroundFacts {
  const L = TERRAIN_FACT_LIMITS
  const length = getWallCurveLength(wall)
  const faces = getWallFaceOffsets(wall)
  const face = outward === 1 ? faces.a : faces.b
  const floor = floorM
  // A wall is read every half metre, a very long one at 400 places.
  const count = Math.min(400, Math.max(2, Math.ceil(length / 0.5)))
  const grounds: number[] = []
  const gaps: number[] = []
  const falls: number[] = []
  const fallsAtWall: number[] = []
  const lows: number[] = []
  let toward = 0
  let earthMax = 0
  let earthSum = 0
  let earthLength = 0
  let faceBefore: WallGroundFacts['faceBefore']
  let normal: Pt = [0, 0]
  for (let i = 0; i <= count; i++) {
    const curve = getWallCurveFrameAt(wall, i / count)
    const out = (distance: number): Pt =>
      frame.toSite(
        curve.point.x + curve.normal.x * (face + outward * distance),
        curve.point.y + curve.normal.y * (face + outward * distance),
      )
    const near = ground(...out(L.fallFromM))
    const far = ground(...out(L.fallFromM + L.fallReachM))
    const fall = ((near - far) / L.fallReachM) * 100
    const atWall = ((near - ground(...out(L.fallFromM + L.fallAtWallM))) / L.fallAtWallM) * 100
    grounds.push(near)
    gaps.push(floor - near)
    falls.push(fall)
    fallsAtWall.push(atWall)
    // The ground from the wall's foot outward, every 0.2 m to 3.1 m: how far it climbs without
    // first falling (a step of more than 100 % is a face, not a climb), and its lowest within 2.5 m.
    const foot = ground(...out(0.1))
    let before = foot
    let reach = 0
    let climb = 0
    let climbing = true
    let lowest = foot
    for (let k = 1; k <= 15; k++) {
      const distance = 0.1 + 0.2 * k
      const here = ground(...out(distance))
      const step = here - before
      if (climbing) {
        if (step < -0.005) climbing = false
        else {
          reach = distance
          if (step <= 0.2) climb += Math.max(0, step)
          else if (!faceBefore || step > faceBefore.heightM)
            faceBefore = { distanceM: round(distance - 0.1), heightM: round(step) }
        }
      }
      if (distance <= 2.5) lowest = Math.min(lowest, here)
      before = here
    }
    lows.push(foot - lowest)
    if (reach >= L.runsToWallReachM && climb >= L.runsToWallRiseM) toward += length / (count + 1)
    const earth = Math.max(0, foot - floor)
    earthMax = Math.max(earthMax, earth)
    earthSum += earth
    if (earth > L.earthAgainstM) earthLength += length / (count + 1)
    if (i === Math.floor(count / 2))
      normal = frame.turn(curve.normal.x * outward, curve.normal.y * outward)
  }
  const windows: WallGroundFacts['windows'] = []
  for (const childId of wall.children ?? []) {
    const node = nodes[childId]
    if (!isNativeWindow(node) || !Array.isArray(node.position)) continue
    const curve = getWallCurveFrameAt(wall, node.position[0] / length)
    const beside = (offset: number): Pt => [
      curve.point.x + curve.normal.x * offset,
      curve.point.y + curve.normal.y * offset,
    ]
    const inside = outward === 1 ? beside(faces.b - 0.15) : beside(faces.a + 0.15)
    const sill = sillOf(wall, node as never, inside, floors, plane, nodes)
    const outsideM = ground(...frame.toSite(...beside(face + outward * 0.15)))
    windows.push({
      windowId: node.id,
      sillM: round(sill),
      outsideM: round(outsideM),
      underGroundM: round(Math.max(0, outsideM - sill)),
    })
  }
  const side = sideOf?.(normal)
  const earthMean = earthSum / (count + 1)
  return {
    wallId: wall.id,
    ...(side ? { side } : {}),
    outward: [round(normal[0]), round(normal[1])],
    lengthM: round(length),
    groundM: rangeOf(grounds),
    floorOverGroundM: rangeOf(gaps),
    fallAwayPercent: { min: round(Math.min(...falls), 1), max: round(Math.max(...falls), 1) },
    fallAtWallPercent: {
      min: round(Math.min(...fallsAtWall), 1),
      max: round(Math.max(...fallsAtWall), 1),
    },
    fallsTowardLengthM: round(toward, 1),
    lowLineUnderFootM: rangeOf(lows),
    earthAgainstM: { max: round(earthMax), mean: round(earthMean) },
    earthLengthM: round(earthLength, 1),
    buriedShare: round(Math.min(1, earthMean / storeyHeightM)),
    ...(faceBefore ? { faceBefore } : {}),
    windows,
  }
}

function doorFacts(
  level: LevelNode,
  floors: SlabNode[],
  frame: Frame,
  plane: number,
  ground: Ground,
  nodes: SceneNodes,
): DoorGroundFacts[] {
  const onFloor = insideOf(floors, floorlessRooms(level, nodes))
  const others = level.children
    .map((id) => nodes[id])
    .filter(
      (node): node is SlabNode =>
        isNativeSlab(node) && !node.recessed && node.polygon.length >= 3 && !floors.includes(node),
    )
  const facts: DoorGroundFacts[] = []
  for (const id of level.children) {
    const wall = nodes[id]
    if (!isNativeWall(wall)) continue
    const length = getWallCurveLength(wall)
    if (length < 0.05) continue
    const faces = getWallFaceOffsets(wall)
    for (const childId of wall.children ?? []) {
      const door = nodes[childId]
      if (!isNativeDoor(door) || !Array.isArray(door.position)) continue
      const { position, height } = door as DoorNode
      const curve = getWallCurveFrameAt(wall, position[0] / length)
      const side = (offset: number): Pt => [
        curve.point.x + curve.normal.x * offset,
        curve.point.y + curve.normal.y * offset,
      ]
      const a = onFloor(side(faces.a + 0.15))
      const b = onFloor(side(faces.b - 0.15))
      if (a === b) continue
      const local = a ? side(faces.b - 0.6) : side(faces.a + 0.6)
      const inside = a ? side(faces.a + 0.15) : side(faces.b - 0.15)
      const sill = sillOf(wall, { position, height }, inside, floors, plane, nodes)
      const at = frame.toSite(...local)
      const landing = others
        .filter((slab) => inPolygon(local[0], local[1], slab.polygon))
        .sort((p, q) => q.elevation - p.elevation)[0]
      const outsideM = landing
        ? plane + slabTerrainHeightAt(landing, nodes, local[0], local[1])
        : ground(...at)
      facts.push({
        doorId: door.id,
        wallId: wall.id,
        levelId: level.id,
        at: [round(at[0]), round(at[1])],
        sillM: round(sill),
        outside: landing ? 'slab' : 'ground',
        ...(landing ? { outsideId: landing.id } : {}),
        outsideM: round(outsideM),
        stepM: round(sill - outsideM),
      })
    }
  }
  return facts
}

export function houseFacts(
  building: BuildingNode,
  site: SiteNode,
  ground: Ground,
  nodes: SceneNodes,
): HouseGroundFacts | null {
  const record = nodes as Record<AnyNodeId, AnyNode>
  const frame = frameOf(building)
  const level = groundLevel(record, building)
  if (!frame || !level) return null
  const plane = levelPlaneWorldY(record, level.id)
  if (plane === null) return null
  const floors = floorSlabsOf(record, level)
  const tops = floors.map((slab) => plane + floorTopOf(nodes, slab))
  const storeyHeight = getLevelFloorToFloorHeight(level.id, record)
  const following = floors.flatMap((slab, index) =>
    followsGround(nodes, slab) ? [tops[index] as number] : [],
  )
  // A lower level under the floor: the floor over it is not in the air, it is a storey.
  const elevationsOf = getLevelElevations(record)
  const below = queryNodes<LevelNode>(nodes, { type: 'level' })
    .filter(
      (each) => elevationsOf.get(each.id)?.buildingId === building.id && each.level < level.level,
    )
    .flatMap((each) => floorSlabsOf(record, each))
  const gaps: number[] = []
  const grounds: number[] = []
  let over = 0
  let air = 0
  floors.forEach((slab, index) => {
    const top = tops[index] as number
    for (const [x, z] of polygonSamples(slab.polygon)) {
      const height = ground(...frame.toSite(x, z))
      grounds.push(height)
      gaps.push(top - height)
      if (height - top > TERRAIN_FACT_LIMITS.groundOverM) over++
      if (
        top - height > TERRAIN_FACT_LIMITS.floorInAirM &&
        // Over a level under it, to the thickness of a wall, the floor is a storey, not in the air.
        !below.some((lower) => inOrNear(x, z, lower.polygon, 0.35))
      )
        air++
    }
  })
  const sideOf = lotSides(site)
  // Doors of the ground level and of the levels under it: a basement that walks out has a door too.
  const elevations = getLevelElevations(record)
  const doors = queryNodes<LevelNode>(nodes, { type: 'level' })
    .filter(
      (node) => elevations.get(node.id)?.buildingId === building.id && node.level <= level.level,
    )
    .flatMap((each) => {
      const eachPlane = levelPlaneWorldY(record, each.id)
      return eachPlane === null
        ? []
        : doorFacts(each, floorSlabsOf(record, each), frame, eachPlane, ground, nodes)
    })
  const floorless = floorlessRooms(level, nodes)
  const overPlate = ([x, z]: Pt) => floors.some((slab) => inPolygon(x, z, slab.polygon))
  const walls = exteriorWalls(level, insideOf(floors, floorless), nodes).map((exterior) =>
    wallFacts(
      exterior,
      frame,
      // A wall with no floor plate inside it (a room with none) is read from its own foot.
      insideSide(exterior).some(overPlate)
        ? Math.max(...tops)
        : plane + wallSupportForNodes(exterior.wall, nodes as Record<string, AnyNode>).elevation,
      ground,
      nodes,
      sideOf,
      floors,
      plane,
      storeyHeight,
    ),
  )
  return {
    buildingId: building.id,
    levelId: level.id,
    standing: levelGradeStanding(record, level.id),
    levelBaseM: round(plane),
    storeyHeightM: round(storeyHeight),
    floorM: rangeOf(tops),
    clearHeightM: round(plane + storeyHeight - Math.max(...tops)),
    floorFollowsGround: following.length > 0,
    followingFloorOverBaseM: round(Math.max(0, ...following.map((top) => top - plane))),
    groundM: {
      lowest: rangeOf(grounds).min,
      highest: rangeOf(grounds).max,
      mean: round(grounds.reduce((sum, value) => sum + value, 0) / grounds.length),
    },
    floorOverGroundM: rangeOf(gaps),
    groundOverFloorShare: round(over / gaps.length),
    floorInAirShare: round(air / gaps.length),
    walls,
    doors,
    roomsAgainstEarth: roomsAgainstEarth(level, walls, doors, nodes),
  }
}

/** Whether two outlines touch or come within a wall's thickness of each other. */
function touches(a: Pt[], b: Pt[]): boolean {
  const reach = 0.35
  return (
    a.some(([x, z]) => inOrNear(x, z, b, reach)) || b.some(([x, z]) => inOrNear(x, z, a, reach))
  )
}

/**
 * What splits the floor of a house's ground level, and the rooms the house holds with no floor:
 * - shared base plates (not a room's own keyed floor) of one house, joined by a room or touching,
 *   standing at different heights (a detached shed on the same level is another floor);
 * - a room with an authored step off its shared base;
 * - a room with no floor plate, measured from its walls' resolved support.
 */
export function floorFindings(house: HouseGroundFacts, nodes: SceneNodes): TerrainFinding[] {
  const L = TERRAIN_FACT_LIMITS
  const record = nodes as Record<AnyNodeId, AnyNode>
  const level = record[house.levelId as AnyNodeId]
  const plane = levelPlaneWorldY(record, house.levelId)
  if (level?.type !== 'level' || plane === null) return []
  const findings: TerrainFinding[] = []
  const nameOf = (zone: ZoneNode) => `${zone.name ?? 'A room'} (${zone.id})`
  const zoneOf = (id: string) => {
    const zone = record[id as AnyNodeId]
    return zone?.type === 'zone' ? zone : undefined
  }
  const floors = floorSlabsOf(record, level)
  const shared = floors.filter(
    (slab) =>
      slab.plateRole === 'base' && !(slab.zoneIds ?? []).some((id) => zoneOf(id)?.floor?.footprint),
  )
  const tops = shared.map((slab) => ({ slab, top: plane + floorTopOf(nodes, slab) }))
  // The plates of one house: joined by a room of the level (with a floor or without) or touching.
  const rooms = level.children.flatMap((id) => {
    const zone = zoneOf(id)
    return zone?.spaceRole === 'room' && zone.polygon.length >= 3 ? [zone.polygon as Pt[]] : []
  })
  const joined = (a: SlabNode, b: SlabNode) =>
    touches(a.polygon as Pt[], b.polygon as Pt[]) ||
    rooms.some((room) => touches(room, a.polygon as Pt[]) && touches(room, b.polygon as Pt[]))
  const groups: (typeof tops)[] = []
  for (const each of tops) {
    const linked = groups.filter((group) => group.some((other) => joined(other.slab, each.slab)))
    const merged = [...linked.flat(), each]
    for (const group of linked) groups.splice(groups.indexOf(group), 1)
    groups.push(merged)
  }
  for (const group of groups) {
    const high = Math.max(...group.map((each) => each.top))
    const low = Math.min(...group.map((each) => each.top))
    if (group.length > 1 && high - low > L.meetM)
      findings.push({
        code: 'floor_split',
        id: level.id,
        value: round(high - low),
        message: `The floor of ${level.id} is split into ${group.length} plates at different heights: ${group
          .map(
            ({ slab, top }) =>
              `${slab.id} at ${top.toFixed(2)} m (${(slab.zoneIds ?? [])
                .map((id) => zoneOf(id)?.name ?? id)
                .join(', ')})`,
          )
          .join('; ')}.`,
      })
  }
  for (const { slab, top } of tops) {
    for (const id of slab.zoneIds ?? []) {
      const zone = zoneOf(id)
      if (!zone || zone.hasFloor === false || zone.floor?.support === 'open') continue
      const floor = plane + roomFloorElevation(nodes, zone.id)
      const step = floor - top
      if (Math.abs(step) <= L.floorLiftM + 1e-9) continue
      findings.push({
        code: 'floor_split',
        id: zone.id,
        value: round(Math.abs(step)),
        message: `${nameOf(zone)} has an authored floor step of ${Math.abs(step).toFixed(2)} m ${step < 0 ? 'under' : 'over'} its shared base (${top.toFixed(2)} m): its walking surface is at ${floor.toFixed(2)} m.`,
      })
    }
  }
  for (const zone of floorlessRooms(level, nodes)) {
    const bases = zone.boundaryWallIds.flatMap((id) => {
      const wall = record[id as AnyNodeId]
      return isNativeWall(wall)
        ? [plane + wallSupportForNodes(wall, record as Record<string, AnyNode>).elevation]
        : []
    })
    const foot = bases.length ? Math.min(...bases) : plane
    const floor = house.floorM.max
    findings.push({
      code: 'room_without_floor',
      id: zone.id,
      value: round(Math.abs(foot - floor)),
      message: `${nameOf(zone)} has no floor plate. Its walls stand at ${foot.toFixed(2)} m, ${Math.abs(foot - floor).toFixed(2)} m ${foot < floor ? 'under' : 'over'} the floor of ${level.id} (${floor.toFixed(2)} m); they are read here with the house's other walls.`,
    })
  }
  return findings
}

/** The rooms of a level that lie along a wall holding earth, with what their openings keep clear. */
function roomsAgainstEarth(
  level: LevelNode,
  walls: WallGroundFacts[],
  doors: DoorGroundFacts[],
  nodes: SceneNodes,
): HouseGroundFacts['roomsAgainstEarth'] {
  const L = TERRAIN_FACT_LIMITS
  const rooms: HouseGroundFacts['roomsAgainstEarth'] = []
  for (const id of level.children) {
    const zone = nodes[id]
    if (zone?.type !== 'zone' || zone.spaceRole !== 'room' || zone.polygon.length < 3) continue
    let frontage = 0
    let earthFrontage = 0
    let clear = 0
    let under = 0
    for (const facts of walls) {
      const wall = nodes[facts.wallId]
      if (!isNativeWall(wall)) continue
      const stretches = stretchesAlongWall(zone, wall)
      const along = stretches.reduce((sum, [from, to]) => sum + to - from, 0)
      if (along <= 0.05) continue
      frontage += along
      if (facts.earthAgainstM.max > L.earthAgainstM)
        earthFrontage += Math.min(along, facts.earthLengthM)
      const within = (openingId: string) => {
        const opening = nodes[openingId]
        const at = (opening as { position?: number[] } | undefined)?.position?.[0]
        return at !== undefined && stretches.some(([from, to]) => at >= from && at <= to)
      }
      for (const window of facts.windows)
        if (within(window.windowId)) window.underGroundM > L.groundOverM ? under++ : clear++
      for (const door of doors)
        if (door.wallId === facts.wallId && within(door.doorId))
          door.stepM < -L.groundOverM ? under++ : clear++
    }
    if (earthFrontage > 0.05)
      rooms.push({
        zoneId: zone.id,
        name: zone.name ?? zone.id,
        frontageM: round(frontage, 1),
        earthFrontageM: round(earthFrontage, 1),
        openingsClear: clear,
        openingsUnderGround: under,
        declared: (zone.metadata as { daylight?: unknown } | undefined)?.daylight !== undefined,
      })
  }
  return rooms
}
