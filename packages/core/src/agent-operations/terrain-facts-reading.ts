import { automaticFloorHeight, floorPlateAtGroundContact } from '../lib/floor-foundation-datum'
import { floorSlabsOf } from '../lib/grade-standing'
import { groundLevelOf } from '../lib/ground-level'
import { getOpeningFloorDatum } from '../lib/opening-floor-datum'
import { classifyEdges, outwardNormal, resolveFrontEdge } from '../lib/setback-envelope'
import { queryNodes } from '../runtime/node-queries'
import type {
  AnyNode,
  AnyNodeId,
  BuildingNode,
  DoorNode,
  LevelNode,
  SiteNode,
  SlabNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { isNativeWall } from '../schema/element-base-kinds'
import { getLevelElevations } from '../services/storey'
import { pointInPolygon as inPolygon } from '../systems/slab/slab-support'
import { getWallCurveFrameAt, getWallCurveLength } from '../systems/wall/wall-curve'
import { getWallFaceOffsets } from '../systems/wall/wall-frame'
import type { Pt, Range, WallGroundFacts } from './terrain-facts-types'
import type { SceneNodes } from './types'

export const round = (value: number, digits = 2) => {
  const k = 10 ** digits
  return Math.round(value * k) / k
}
/** The least and the greatest of a list, by a loop: a long list is not spread onto the stack. */
export const rangeOf = (values: number[]): Range => {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const value of values) {
    if (value < min) min = value
    if (value > max) max = value
  }
  return { min: round(min), max: round(max) }
}

export type Frame = {
  building: BuildingNode
  toSite: (x: number, z: number) => Pt
  toLocal: (x: number, z: number) => Pt
  /** A building-local direction in the site frame. */
  turn: (x: number, z: number) => Pt
}

export function frameOf(building: BuildingNode): Frame | null {
  if (Math.abs(building.rotation[0]) > 1e-9 || Math.abs(building.rotation[2]) > 1e-9) return null
  const cos = Math.cos(building.rotation[1])
  const sin = Math.sin(building.rotation[1])
  const [px, , pz] = building.position
  return {
    building,
    toSite: (x, z) => [cos * x + sin * z + px, -sin * x + cos * z + pz],
    toLocal: (x, z) => [cos * (x - px) - sin * (z - pz), sin * (x - px) + cos * (z - pz)],
    turn: (x, z) => [cos * x + sin * z, -sin * x + cos * z],
  }
}

export type Ground = (x: number, z: number) => number

/** A floor that rests on the ground and takes its height from it, not from what was drawn. */
export function followsGround(nodes: SceneNodes, slab: SlabNode): boolean {
  return (
    slab.plateRole === 'base' &&
    slab.floorHeight === undefined &&
    slab.referenceFloorElevation === undefined &&
    floorPlateAtGroundContact(nodes as Record<string, AnyNode>, slab)
  )
}

/**
 * The top of a floor slab over its level's base. A floor that follows the ground is read from the
 * ground as it lies now: its stored elevation is only rewritten when the scene next settles.
 */
export function floorTopOf(nodes: SceneNodes, slab: SlabNode): number {
  return followsGround(nodes, slab)
    ? automaticFloorHeight(nodes as Record<string, AnyNode>, slab)
    : slab.elevation
}

/** Corners and a grid across a polygon, no finer than half a metre, capped so a big plate stays cheap. */
export function polygonSamples(polygon: Pt[], stepM = 0.5, cap = 40): Pt[] {
  const samples: Pt[] = [...polygon]
  const xs = polygon.map(([x]) => x)
  const zs = polygon.map(([, z]) => z)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minZ = Math.min(...zs)
  const maxZ = Math.max(...zs)
  const stepX = Math.max(stepM, (maxX - minX) / cap)
  const stepZ = Math.max(stepM, (maxZ - minZ) / cap)
  for (let x = minX + stepX / 2; x < maxX; x += stepX)
    for (let z = minZ + stepZ / 2; z < maxZ; z += stepZ)
      if (inPolygon(x, z, polygon)) samples.push([x, z])
  return samples
}

export function shoelace(polygon: Pt[]): number {
  let sum = 0
  for (let i = 0; i < polygon.length; i++) {
    const [x, z] = polygon[i] as Pt
    const [nx, nz] = polygon[(i + 1) % polygon.length] as Pt
    sum += x * nz - nx * z
  }
  return Math.abs(sum / 2)
}

/** The level a building stands on the ground by: the one it names or the stack gives, else its lowest floor. */
export function groundLevel(
  nodes: Record<AnyNodeId, AnyNode>,
  building: BuildingNode,
): LevelNode | null {
  const named = groundLevelOf(nodes, building.id)?.level
  if (named && floorSlabsOf(nodes, named).length) return named
  const elevations = getLevelElevations(nodes)
  const levels = queryNodes<LevelNode>(nodes, { type: 'level' })
    .filter(
      (node) =>
        elevations.get(node.id)?.buildingId === building.id && floorSlabsOf(nodes, node).length > 0,
    )
    .sort((a, b) => a.level - b.level)
  return levels.find((level) => level.level >= 0) ?? levels[0] ?? null
}

/** The side of the lot a direction faces: the role of the lot edge whose outward normal it follows best. */
export function lotSides(site: SiteNode): ((outward: Pt) => WallGroundFacts['side']) | null {
  const points = site.polygon?.points as Pt[] | undefined
  if (!points || points.length < 3) return null
  if (site.frontEdge === undefined && !site.streetEdges?.length) return null
  const roles = classifyEdges(
    points,
    resolveFrontEdge(points, site.frontEdge, site.northRotation),
    site.streetEdges,
  )
  const normals = points.map((_, index) => outwardNormal(points, index))
  return ([ox, oz]) => {
    let best = 0
    let bestDot = Number.NEGATIVE_INFINITY
    normals.forEach(([nx, nz], index) => {
      const dot = ox * nx + oz * nz
      if (dot > bestDot) {
        bestDot = dot
        best = index
      }
    })
    const role = roles[best]
    return role === 'front' || role === 'rear' || role === 'left' || role === 'right'
      ? role
      : undefined
  }
}

/**
 * The sill of a door or a window over the datum. Its height is counted from the floor it stands
 * on; a floor that follows the ground is read as it lies now, like the floor itself.
 */
export function sillOf(
  wall: WallNode,
  opening: { position: [number, number, number]; height: number },
  inside: Pt,
  floors: SlabNode[],
  plane: number,
  nodes: SceneNodes,
): number {
  const floor = floors.find((slab) => inPolygon(inside[0], inside[1], slab.polygon))
  const datum =
    floor && followsGround(nodes, floor)
      ? automaticFloorHeight(nodes as Record<string, AnyNode>, floor)
      : getOpeningFloorDatum(wall, opening as DoorNode, nodes)
  return plane + datum + opening.position[1] - opening.height / 2
}

/** Whether a point lies in a polygon or within `reach` of its edges. */
export function inOrNear(x: number, z: number, polygon: Pt[], reach: number): boolean {
  if (inPolygon(x, z, polygon)) return true
  for (let i = 0; i < polygon.length; i++) {
    const [ax, az] = polygon[i] as Pt
    const [bx, bz] = polygon[(i + 1) % polygon.length] as Pt
    const dx = bx - ax
    const dz = bz - az
    const lengthSq = dx * dx + dz * dz
    const t = lengthSq ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lengthSq)) : 0
    if (Math.hypot(x - ax - dx * t, z - az - dz * t) <= reach) return true
  }
  return false
}

export type Exterior = { wall: WallNode; outward: 1 | -1 }

export function floorlessRooms(level: LevelNode, nodes: SceneNodes): ZoneNode[] {
  return level.children.flatMap((id) => {
    const zone = nodes[id as AnyNodeId]
    return zone?.type === 'zone' &&
      zone.spaceRole === 'room' &&
      zone.hasFloor === false &&
      zone.polygon.length >= 3
      ? [zone]
      : []
  })
}

/** Whether a point of a level is inside its house: over a floor plate, or in a room with none. */
export function insideOf(floors: SlabNode[], floorless: ZoneNode[]) {
  return ([x, z]: Pt) =>
    floors.some((slab) => inPolygon(x, z, slab.polygon)) ||
    floorless.some((zone) => inPolygon(x, z, zone.polygon))
}

/** The walls of a level with the house on one side only, and which side is out. */
export function exteriorWalls(
  level: LevelNode,
  onFloor: (point: Pt) => boolean,
  nodes: SceneNodes,
): Exterior[] {
  const found: Exterior[] = []
  for (const id of level.children) {
    const wall = nodes[id]
    if (!isNativeWall(wall)) continue
    const length = getWallCurveLength(wall)
    if (length < 0.05) continue
    const faces = getWallFaceOffsets(wall)
    let a = 0
    let b = 0
    for (const t of [0.2, 0.5, 0.8]) {
      const frame = getWallCurveFrameAt(wall, t)
      const side = (offset: number): Pt => [
        frame.point.x + frame.normal.x * offset,
        frame.point.y + frame.normal.y * offset,
      ]
      if (onFloor(side(faces.a + 0.15))) a++
      if (onFloor(side(faces.b - 0.15))) b++
    }
    // Floor on the `b` side alone: the `a` side is out, along the normal.
    if (b >= 2 && a === 0) found.push({ wall, outward: 1 })
    else if (a >= 2 && b === 0) found.push({ wall, outward: -1 })
  }
  return found
}

/** Points just inside an exterior wall, at a fifth, half and four fifths of its length. */
export function insideSide({ wall, outward }: Exterior): Pt[] {
  const faces = getWallFaceOffsets(wall)
  const offset = outward === 1 ? faces.b - 0.15 : faces.a + 0.15
  return [0.2, 0.5, 0.8].map((t) => {
    const frame = getWallCurveFrameAt(wall, t)
    return [frame.point.x + frame.normal.x * offset, frame.point.y + frame.normal.y * offset]
  })
}
