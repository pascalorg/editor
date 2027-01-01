import { isImmutableNodeRecord, levelById, queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type {
  AnyNode,
  AnyNodeId,
  BuildingNode,
  DoorNode,
  LevelNode,
  SlabNode,
  ZoneNode,
} from '../schema'
import { isNativeDoor, isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import {
  BELOW_GRADE_TOLERANCE,
  getLevelElevations,
  isLevelBelowGrade,
  levelFloorWorldY,
  levelPlaneWorldY,
} from '../services/storey'
import { pointInPolygon } from '../systems/slab/slab-support'
import { getWallCurveFrameAt, getWallCurveLength } from '../systems/wall/wall-curve'
import { getWallFaceOffsets } from '../systems/wall/wall-frame'
import { levelUnderNamedGround } from './ground-level'
import { getOpeningFloorDatum } from './opening-floor-datum'
import { area, intersection, union } from './polygon-boolean'
import { isSiteFlatwork } from './site-flatwork'
import { heightAt, type TerrainField } from './terrain-field'
import { terrainFieldOf } from './terrain-source'
import { levelLocalToWorldXZ, SITE_DATUM_Y } from './terrain-support-query'

/**
 * Where a level stands against the ground as it actually lies: at grade, below it everywhere,
 * or below it on part of its footprint — a hillside can bury half a floor whose other half
 * walks out. `isLevelBelowGrade` alone only knows the flat datum, so a street raised 6 m over
 * a garden level left every floor "at grade" and the ground never veiled.
 */
export type LevelGradeStanding = 'at-grade' | 'partly-below-grade' | 'below-grade'

/** Sample lines per footprint side at most: enough to catch a slope crossing a floor plate. */
const MAX_SAMPLE_LINES = 17

/**
 * `levelId`'s standing against the ground. When its building names a ground level, the line is the
 * word: a level under it is below grade, and one at or over it is not buried by the stack's own
 * elevations (a basement added under a house, a floor the stack lifted). Where the sculpted terrain
 * stands over a floor's slabs (sampled against the field, the ground over each slab's own floor
 * where it stands more than {@link BELOW_GRADE_TOLERANCE} above it: a split level's sunken room is
 * judged at its own height, not at the raised part's) it still decides how much of that floor is
 * buried: a hillside buries half a floor whose other half walks out, and a floor under the line the
 * terrain leaves out of the ground reads as partly below. Without a named ground level, or a field,
 * the flat datum answers exactly as before. `'at-grade'` for an id that is no level.
 */
export function levelGradeStanding(
  nodes: Record<AnyNodeId, AnyNode>,
  levelId: string,
): LevelGradeStanding {
  const level = levelById(nodes, levelId)
  if (!level) return 'at-grade'
  const under = levelUnderNamedGround(nodes, level)
  const flat: LevelGradeStanding =
    under === null
      ? isLevelBelowGrade(nodes, levelId)
        ? 'below-grade'
        : 'at-grade'
      : under
        ? 'below-grade'
        : 'at-grade'
  const field = terrainFieldOverLevel(nodes, level)
  if (!field) return under === null ? flatFloorsStanding(nodes, level, flat) : flat

  const samples = footprintFloorSamples(nodes, level, field)
  if (samples.length === 0) return flat
  let buried = 0
  for (const [worldX, worldZ, floorY] of samples) {
    if (heightAt(field, worldX, worldZ) - floorY > BELOW_GRADE_TOLERANCE) buried += 1
  }
  if (buried === 0) return under ? 'partly-below-grade' : 'at-grade'
  return buried === samples.length ? 'below-grade' : 'partly-below-grade'
}

/**
 * Whether the ground stands over `levelId`'s floor at a plan point of the level (building-local
 * metres): everywhere on a level below grade, nowhere on one at grade, and on a level only partly
 * below grade the floor under the point judged against the terrain, or against the datum on a flat
 * site (the sunken room of a split level), the reading `levelGradeStanding` makes of the whole
 * floor. A wall or a room asks it where the level as a whole is only partly buried.
 */
export function groundCovers(
  nodes: Record<AnyNodeId, AnyNode>,
  levelId: string,
): (x: number, z: number) => boolean {
  const standing = levelGradeStanding(nodes, levelId)
  const level = nodes[levelId as LevelNode['id']]
  const floorY = levelFloorWorldY(nodes, levelId)
  if (standing !== 'partly-below-grade' || level?.type !== 'level' || floorY === null) {
    const covered = standing === 'below-grade'
    return () => covered
  }
  const field = terrainFieldOverLevel(nodes, level)
  const placed = placedBuilding(nodes, level)
  const plane = levelPlaneWorldY(nodes, levelId)
  const slabs = floorSlabsOf(nodes, level)
  return (x, z) => {
    const slab = plane === null ? undefined : slabs.find((s) => pointInPolygon(x, z, s.polygon))
    const floor = plane !== null && slab ? plane + slab.elevation : floorY
    if (!field) return floorBuriedOnFlatSite(floor)
    const [worldX, worldZ] = levelLocalToWorldXZ(placed, x, z)
    return heightAt(field, worldX, worldZ) - floor > BELOW_GRADE_TOLERANCE
  }
}

/**
 * A flat site with no ground line named: the datum is the ground under every floor, and each floor
 * slab of the level is judged against it as the sampled path judges them against the field. A split
 * level whose raised part sits at grade is partly below grade over its sunken room, not at grade
 * on the strength of its highest floor. A level with no floor slab reads as `fallback` (its plane).
 */
function flatFloorsStanding(
  nodes: Record<AnyNodeId, AnyNode>,
  level: LevelNode,
  fallback: LevelGradeStanding,
): LevelGradeStanding {
  const plane = levelPlaneWorldY(nodes, level.id)
  if (plane === null) return fallback
  const slabs = floorSlabsOf(nodes, level)
  if (slabs.length === 0) return fallback
  const buried = slabs.filter((slab) =>
    floorBuriedOnFlatSite(plane + slabGradeElevation(nodes, level, slab)),
  ).length
  if (buried === 0) return 'at-grade'
  return buried === slabs.length ? 'below-grade' : 'partly-below-grade'
}

/** Whether a floor at world Y `floorY` lies under a flat site's datum by more than the tolerance. */
export function floorBuriedOnFlatSite(floorY: number): boolean {
  return SITE_DATUM_Y - floorY > BELOW_GRADE_TOLERANCE
}

type Box2 = { minX: number; maxX: number; minZ: number; maxZ: number }

function ringBbox(polygon: ReadonlyArray<readonly [number, number]>): Box2 {
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (let i = 0; i < polygon.length; i += 1) {
    const [x, z] = polygon[i]!
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minX, maxX, minZ, maxZ }
}

function boxesOverlapPad(a: Box2, b: Box2, pad: number): boolean {
  return (
    a.minX <= b.maxX + pad &&
    b.minX <= a.maxX + pad &&
    a.minZ <= b.maxZ + pad &&
    b.minZ <= a.maxZ + pad
  )
}

/** Quantisation margin matching polygon-boolean's 1e-4 rounding with headroom. */
const BBOX_QUANTISE_PAD = 1e-3

const floorSlabsMemo = new WeakMap<object, { version: number; levels: Map<string, SlabNode[]> }>()
const floorSlabsByLevel = new Map<
  string,
  { slabs: SlabNode[]; rooms: ZoneNode[]; floors: SlabNode[] }
>()
const slabRoomOverlapCache = new WeakMap<SlabNode, WeakMap<ZoneNode, number>>()
const SLAB_ROOM_OVERLAP_VALUE_CACHE_LIMIT = 2048
const slabRoomOverlapValueCache = new Map<string, number>()
const ringBoxCache = new WeakMap<object, Box2>()
const ringKeyCache = new WeakMap<object, string>()

function ringKeyOf(ring: ReadonlyArray<readonly [number, number]>, cacheable: boolean): string {
  if (cacheable && Object.isFrozen(ring)) {
    const hit = ringKeyCache.get(ring)
    if (hit !== undefined) return hit
  }
  let out = ''
  for (let i = 0; i < ring.length; i += 1) {
    const pt = ring[i]!
    out += `${pt[0]},${pt[1]};`
  }
  if (cacheable && Object.isFrozen(ring)) ringKeyCache.set(ring, out)
  return out
}

function roomPolygonKey(room: ZoneNode, cacheable: boolean): string {
  let key = ringKeyOf(room.polygon, cacheable)
  const holes = room.holes
  if (holes && holes.length > 0) {
    for (let i = 0; i < holes.length; i += 1) {
      key += `|${ringKeyOf(holes[i]!, cacheable)}`
    }
  }
  return key
}

function getRingBbox(polygon: Array<[number, number]>, cacheable: boolean): Box2 {
  if (!cacheable) return ringBbox(polygon)
  let box = ringBoxCache.get(polygon)
  if (!box) {
    box = ringBbox(polygon)
    ringBoxCache.set(polygon, box)
  }
  return box
}

function slabRoomOverlapArea(slab: SlabNode, room: ZoneNode, cacheable: boolean): number {
  if (cacheable) {
    let byRoom = slabRoomOverlapCache.get(slab)
    const hit = byRoom?.get(room)
    if (hit !== undefined) return hit
    const valueKey = `${ringKeyOf(slab.polygon, true)}#${roomPolygonKey(room, true)}`
    const valueHit = slabRoomOverlapValueCache.get(valueKey)
    if (valueHit !== undefined) {
      if (!byRoom) {
        byRoom = new WeakMap()
        slabRoomOverlapCache.set(slab, byRoom)
      }
      byRoom.set(room, valueHit)
      return valueHit
    }
    const value = area(intersection(slab.polygon, { outer: room.polygon, holes: room.holes ?? [] }))
    slabRoomOverlapValueCache.set(valueKey, value)
    if (slabRoomOverlapValueCache.size > SLAB_ROOM_OVERLAP_VALUE_CACHE_LIMIT) {
      const oldest = slabRoomOverlapValueCache.keys().next().value
      if (oldest !== undefined) slabRoomOverlapValueCache.delete(oldest)
    }
    if (!byRoom) {
      byRoom = new WeakMap()
      slabRoomOverlapCache.set(slab, byRoom)
    }
    byRoom.set(room, value)
    return value
  }
  return area(intersection(slab.polygon, { outer: room.polygon, holes: room.holes ?? [] }))
}

function sameNodeRefs<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** A slab its author tagged as an outdoor terrace: part of the level, not of the house's floor. */
export function isOutdoorTerrace(slab: Pick<SlabNode, 'metadata'>): boolean {
  const { metadata } = slab
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    (metadata as { terrace?: unknown }).terrace === true
  )
}

/**
 * The floor slabs of the house on a level: not a basin, not site flatwork, with a plan, and on a
 * level with rooms, under one of them. A slab outside every room (an entry pad, a stoop) is the
 * site's, as flatwork is, not a floor the ground can bury; on a level without rooms, a tagged
 * terrace is left out while another slab makes the floor.
 */
export function floorSlabsOf(nodes: Record<AnyNodeId, AnyNode>, level: LevelNode): SlabNode[] {
  const version = nodeRecordVersion(nodes)
  let entry: { version: number; levels: Map<string, SlabNode[]> } | undefined
  if (version !== undefined) {
    entry = floorSlabsMemo.get(nodes)
    if (!entry || entry.version !== version) {
      entry = { version, levels: new Map() }
      floorSlabsMemo.set(nodes, entry)
    }
    const hit = entry.levels.get(level.id)
    if (hit) return hit
  }

  const slabs: SlabNode[] = []
  const rooms: ZoneNode[] = []
  for (const childId of level.children ?? []) {
    const child = nodes[childId as AnyNodeId]
    const space = child?.type === 'zone' ? child : undefined
    if (space?.spaceRole === 'room' && space.polygon.length >= 3) rooms.push(space)
    if (!isNativeSlab(child) || child.recessed === true || child.polygon.length < 3) continue
    if (isSiteFlatwork(child)) continue
    slabs.push(child)
  }

  const cacheable = isImmutableNodeRecord(nodes)
  if (cacheable) {
    const prev = floorSlabsByLevel.get(level.id)
    if (prev && sameNodeRefs(prev.slabs, slabs) && sameNodeRefs(prev.rooms, rooms)) {
      entry?.levels.set(level.id, prev.floors)
      return prev.floors
    }
  }

  let floors: SlabNode[]
  if (rooms.length === 0) {
    const indoors = slabs.filter((slab) => !isOutdoorTerrace(slab))
    floors = indoors.length > 0 ? indoors : slabs
  } else {
    const roomEntries = rooms.map((room) => ({
      room,
      box: getRingBbox(room.polygon, cacheable),
    }))
    floors = []
    for (const slab of slabs) {
      const slabBox = getRingBbox(slab.polygon, cacheable)
      let overlapping: ZoneNode[] | null = null
      let included = false
      let sumArea = 0
      for (let i = 0; i < roomEntries.length; i += 1) {
        const roomEntry = roomEntries[i]!
        if (!boxesOverlapPad(slabBox, roomEntry.box, BBOX_QUANTISE_PAD)) continue
        const overlap = slabRoomOverlapArea(slab, roomEntry.room, cacheable)
        if (overlap > OUTDOOR_SLAB_AREA) {
          included = true
          break
        }
        if (overlap > 0) {
          sumArea += overlap
          if (!overlapping) overlapping = []
          overlapping.push(roomEntry.room)
        }
      }
      if (!included && overlapping && overlapping.length > 1 && sumArea > OUTDOOR_SLAB_AREA) {
        const combined = union(
          overlapping.map((room) => ({ outer: room.polygon, holes: room.holes ?? [] })),
        )
        included = area(intersection(slab.polygon, combined)) > OUTDOOR_SLAB_AREA
      }
      if (included) floors.push(slab)
    }
  }

  if (cacheable) {
    floorSlabsByLevel.set(level.id, { slabs, rooms, floors })
    if (floorSlabsByLevel.size > 64) {
      floorSlabsByLevel.delete(floorSlabsByLevel.keys().next().value!)
    }
  }
  entry?.levels.set(level.id, floors)
  return floors
}

/** A slab sharing less than this with the level's rooms (m²) stands outside them. */
const OUTDOOR_SLAB_AREA = 1e-3

/** How far past a wall's face a door's two sides are looked at. */
const DOOR_SIDE_REACH = 0.1

const gradeElevationsMemo = new WeakMap<
  object,
  { version: number; levels: Map<string, Map<string, number>> }
>()

/**
 * The level-local elevation the ground is judged against over a floor slab: its own top, except
 * for a floor sunk under its level's floor that opens to the outside through a door reaching down
 * to it (a garage below the house, its door onto the drive). The ground outside that door comes
 * down to it, so it is no basement: it is judged at its level's floor, and does not leave the
 * level partly below grade.
 */
export function slabGradeElevation(
  nodes: Record<AnyNodeId, AnyNode>,
  level: LevelNode,
  slab: SlabNode,
): number {
  const version = nodeRecordVersion(nodes)
  if (version === undefined) {
    const walkOuts = sunkenFloorsOpeningOut(nodes, level)
    return walkOuts.get(slab.id) ?? slab.elevation
  }
  let entry = gradeElevationsMemo.get(nodes)
  if (!entry || entry.version !== version) {
    entry = { version, levels: new Map() }
    gradeElevationsMemo.set(nodes, entry)
  }
  let walkOuts = entry.levels.get(level.id)
  if (!walkOuts) {
    walkOuts = sunkenFloorsOpeningOut(nodes, level)
    entry.levels.set(level.id, walkOuts)
  }
  return walkOuts.get(slab.id) ?? slab.elevation
}

/**
 * The world Y of `level`'s lowest floor as the ground judges it ({@link slabGradeElevation}): a
 * garage sunk under the floor and opening out to the drive leaves it at the level's floor. `null`
 * for a level with no floor slab, or no plane.
 */
export function levelGradeFloorWorldY(
  nodes: Record<AnyNodeId, AnyNode>,
  level: LevelNode,
): number | null {
  const plane = levelPlaneWorldY(nodes, level.id)
  const slabs = floorSlabsOf(nodes, level)
  if (plane === null || slabs.length === 0) return null
  return plane + Math.min(...slabs.map((slab) => slabGradeElevation(nodes, level, slab)))
}

/** {@link slabGradeElevation}'s exceptions on `level`: slab id to the level floor it is judged at. */
function sunkenFloorsOpeningOut(
  nodes: Record<AnyNodeId, AnyNode>,
  level: LevelNode,
): Map<string, number> {
  const walkOuts = new Map<string, number>()
  const slabs = floorSlabsOf(nodes, level)
  if (slabs.length < 2) return walkOuts
  let floor = -Infinity
  let minElevation = Infinity
  for (const slab of slabs) {
    if (slab.elevation > floor) floor = slab.elevation
    if (slab.elevation < minElevation) minElevation = slab.elevation
  }
  if (!(minElevation < floor)) return walkOuts

  const cacheable = isImmutableNodeRecord(nodes)
  const slabEntries = slabs.map((slab) => ({
    slab,
    box: getRingBbox(slab.polygon, cacheable),
  }))
  const floorsAt = (x: number, z: number): SlabNode[] => {
    const found: SlabNode[] = []
    for (let i = 0; i < slabEntries.length; i += 1) {
      const { slab, box } = slabEntries[i]!
      if (x < box.minX || x > box.maxX || z < box.minZ || z > box.maxZ) continue
      if (pointInPolygon(x, z, slab.polygon)) found.push(slab)
    }
    return found
  }
  for (const wallId of level.children) {
    const wall = nodes[wallId as AnyNodeId]
    if (!isNativeWall(wall)) continue
    const children = wall.children
    if (!children || children.length === 0) continue
    let length = -1
    let faces: ReturnType<typeof getWallFaceOffsets> | null = null
    for (const doorId of children) {
      const door = nodes[doorId as AnyNodeId]
      if (!isNativeDoor(door)) continue
      const { position, height } = door as DoorNode
      // A raw legacy door places itself by `offset` until it is loaded.
      if (!Array.isArray(position)) continue
      if (length < 0) {
        length = getWallCurveLength(wall)
        if (length < 1e-9) break
        faces = getWallFaceOffsets(wall)
      }
      const frame = getWallCurveFrameAt(wall, position[0] / length)
      const a = floorsAt(
        frame.point.x + frame.normal.x * (faces!.a + DOOR_SIDE_REACH),
        frame.point.y + frame.normal.y * (faces!.a + DOOR_SIDE_REACH),
      )
      const b = floorsAt(
        frame.point.x + frame.normal.x * (faces!.b - DOOR_SIDE_REACH),
        frame.point.y + frame.normal.y * (faces!.b - DOOR_SIDE_REACH),
      )
      // A door between a floor and no floor at all opens to the outside.
      const inside = a.length === 0 ? b : b.length === 0 ? a : []
      let hasSunken = false
      for (const slab of inside) {
        if (slab.elevation < floor) {
          hasSunken = true
          break
        }
      }
      if (!hasSunken) continue
      const bottom = getOpeningFloorDatum(wall, door as DoorNode, nodes) + position[1] - height / 2
      for (const slab of inside)
        if (slab.elevation < floor && bottom <= slab.elevation + BELOW_GRADE_TOLERANCE)
          walkOuts.set(slab.id, floor)
    }
  }
  // The rest of that floor: a garage's floor may be several plates at its height (of its room, or
  // joining the one the door is on).
  for (let grown = walkOuts.size > 0; grown; ) {
    grown = false
    for (let i = 0; i < slabEntries.length; i += 1) {
      const { slab, box } = slabEntries[i]!
      if (walkOuts.has(slab.id)) continue
      const joined = slabEntries.some(
        ({ slab: other, box: otherBox }) =>
          walkOuts.has(other.id) &&
          Math.abs(other.elevation - slab.elevation) < 1e-3 &&
          ((slab.zoneIds ?? []).some((id) => other.zoneIds?.includes(id)) ||
            (boxesOverlapPad(box, otherBox, BBOX_QUANTISE_PAD) &&
              union([slab.polygon, other.polygon]).length === 1)),
      )
      if (joined) {
        walkOuts.set(slab.id, floor)
        grown = true
      }
    }
  }
  return walkOuts
}

/** The site's terrain field for the site this level stands on, or null on a flat site. */
export function terrainFieldOverLevel(
  nodes: Record<AnyNodeId, AnyNode>,
  level: LevelNode,
): TerrainField | null {
  const buildingId = getLevelElevations(nodes).get(level.id)?.buildingId
  const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
  const site =
    (building?.parentId ? nodes[building.parentId as AnyNodeId] : undefined) ??
    queryNodes(nodes, { type: 'site' })[0]
  const owner = site?.type === 'site' ? site : undefined
  return owner ? terrainFieldOf(owner, nodes) : null
}

const slabSamplesCache = new WeakMap<
  object,
  { spacing: number; samples: Array<[number, number]> }
>()

function getSlabSamples(
  polygon: Array<[number, number]>,
  spacing: number,
  cacheable: boolean,
): Array<[number, number]> {
  if (cacheable) {
    const hit = slabSamplesCache.get(polygon)
    if (hit && hit.spacing === spacing) return hit.samples
    const samples = slabSamples(polygon, spacing)
    slabSamplesCache.set(polygon, { spacing, samples })
    return samples
  }
  return slabSamples(polygon, spacing)
}

/**
 * World XZ samples over the level's floor slabs: each slab's corners plus a grid across it no
 * coarser than the terrain's own spacing, capped so a big plate stays cheap. Slabs are the
 * footprint the ground's hole already trusts (`belowGradeFootprints`).
 */
export function footprintSamples(
  nodes: Record<AnyNodeId, AnyNode>,
  level: LevelNode,
  field: TerrainField,
): Array<[number, number]> {
  const buildingId = getLevelElevations(nodes).get(level.id)?.buildingId
  const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
  const placed = building?.type === 'building' ? building : null
  const plane = levelPlaneWorldY(nodes, level.id)
  if (plane === null) return []
  const cacheable = isImmutableNodeRecord(nodes)
  const samples: Array<[number, number]> = []
  for (const slab of floorSlabsOf(nodes, level)) {
    for (const [x, z] of getSlabSamples(slab.polygon, field.spacing, cacheable)) {
      samples.push(levelLocalToWorldXZ(placed, x, z))
    }
  }
  return samples
}

/**
 * {@link footprintSamples} with the world Y of the top of the floor slab each sample lies on as a
 * third coordinate: a level with floors at several heights (a split level) is buried by the ground
 * over each of them, not over the highest alone.
 */
export function footprintFloorSamples(
  nodes: Record<AnyNodeId, AnyNode>,
  level: LevelNode,
  field: TerrainField,
): Array<[number, number, number]> {
  const buildingId = getLevelElevations(nodes).get(level.id)?.buildingId
  const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
  const placed = building?.type === 'building' ? building : null
  const plane = levelPlaneWorldY(nodes, level.id)
  if (plane === null) return []
  const cacheable = isImmutableNodeRecord(nodes)
  const samples: Array<[number, number, number]> = []
  for (const slab of floorSlabsOf(nodes, level)) {
    const floorY = plane + slabGradeElevation(nodes, level, slab)
    for (const [x, z] of getSlabSamples(slab.polygon, field.spacing, cacheable)) {
      const [worldX, worldZ] = levelLocalToWorldXZ(placed, x, z)
      samples.push([worldX, worldZ, floorY])
    }
  }
  return samples
}

function placedBuilding(nodes: Record<AnyNodeId, AnyNode>, level: LevelNode): BuildingNode | null {
  const buildingId = getLevelElevations(nodes).get(level.id)?.buildingId
  const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
  return building?.type === 'building' ? (building as BuildingNode) : null
}

function slabSamples(polygon: Array<[number, number]>, spacing: number): Array<[number, number]> {
  const samples: Array<[number, number]> = [...polygon]
  const { minX, maxX, minZ, maxZ } = ringBbox(polygon)
  const stepX = Math.max(spacing, (maxX - minX) / (MAX_SAMPLE_LINES - 1))
  const stepZ = Math.max(spacing, (maxZ - minZ) / (MAX_SAMPLE_LINES - 1))
  for (let x = minX + stepX / 2; x < maxX; x += stepX) {
    for (let z = minZ + stepZ / 2; z < maxZ; z += stepZ) {
      if (pointInPolygon(x, z, polygon)) samples.push([x, z])
    }
  }
  return samples
}
