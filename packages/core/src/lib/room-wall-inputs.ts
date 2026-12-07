import { queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId, DoorNode, WallNode, WindowNode } from '../schema'
import { getLevelAbove, getLevelElevations, getWallTop } from '../services/storey'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import {
  getWallCurveLength,
  getWallCurveStationAtPoint,
  isCurvedWall,
} from '../systems/wall/wall-curve'
import { getWallPlanFootprint } from '../systems/wall/wall-footprint'
import { getDoorOpeningSize } from './door-opening'
import { wallOpeningBand } from './floor-opening-footprints'
import { openingHostFacing } from './opening-casing'
import { getOpeningWallCut, wallSupportForNodes } from './opening-floor-datum'
import { difference } from './polygon-boolean'

type Point = [number, number]
const levelCache = new Map<string, { revision: string; inputs: RoomWallInput[] }>()
const nodeRevisions = new WeakMap<object, number>()
let nextNodeRevision = 0

function dependencyRevision(node: AnyNode | undefined): number | undefined {
  if (!node) return undefined
  let revision = nodeRevisions.get(node)
  if (revision === undefined) {
    revision = ++nextNodeRevision
    nodeRevisions.set(node, revision)
  }
  return revision
}

function documentOpening(node: DoorNode | WindowNode, nodes: Readonly<Record<string, AnyNode>>) {
  const parent = nodes[node.parentId ?? '']
  return (
    !node.source &&
    !node.roofSegmentId &&
    !(node.type === 'window' && node.dormerId) &&
    parent?.type !== 'dormer' &&
    parent?.type !== 'roof-segment' &&
    !(node.type === 'door' && (node.doorCloser || node.doorType === 'garage-rollup')) &&
    !!node.position &&
    !!node.width &&
    !!node.height
  )
}

/** A wall and every hosted opening share one input path and its producer readiness. */
export function usesDocumentRoomGeometry(
  node: WallNode | DoorNode | WindowNode,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  const parent = nodes[node.parentId ?? '']
  const wall = node.type === 'wall' ? node : parent
  if (wall?.type !== 'wall') return node.type !== 'wall' && documentOpening(node, nodes)
  const level = nodes[wall.parentId ?? '']
  if (level?.type !== 'level') return false
  const buildingId = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(
    level.id,
  )?.buildingId
  const building = nodes[buildingId ?? '']
  if (building?.type === 'building' && (building.rotation[0] || building.rotation[2])) return false
  if (
    !wall.start ||
    !wall.end ||
    (wall.wallType && wall.wallType !== 'standard') ||
    isCurvedWall(wall) ||
    wall.endHeightOffset ||
    wall.fillToTerrain ||
    wall.underpinning ||
    wall.finishScripts ||
    wall.skirting?.enabled ||
    wall.crown?.enabled ||
    wall.chairRail?.enabled
  )
    return false
  const length = getWallCurveLength(wall)
  if (length < 1e-9) return false
  for (const id of wall.children ?? []) {
    const child = nodes[id]
    if (child?.type === 'item') return false
    if (child?.type !== 'door' && child?.type !== 'window') continue
    if (
      !documentOpening(child, nodes) ||
      (child.type === 'window' && child.corner) ||
      (child.openingShape && child.openingShape !== 'rectangle')
    )
      return false
    const size = getDoorOpeningSize(child)
    const center = child.position[0] - size.leafOffsetX * openingHostFacing(child)
    if (center - size.width / 2 < 0 || center + size.width / 2 > length) return false
  }
  const support = wallSupportForNodes(wall, nodes)
  return [...support.baseSegments, ...support.faceBottom.a, ...support.faceBottom.b].every(
    (span) =>
      span.elevation === support.elevation &&
      (span.endElevation ?? span.elevation) === support.elevation,
  )
}
export type RoomWallInput = {
  id: string
  footprint: Point[]
  mapFootprints: Point[][]
  baseSpans: { start: number; end: number; elevation: number; endElevation?: number }[]
  openings: { t0: number; t1: number; sill: number; head: number; band: Point[] }[]
  bottom: number
  top: [number, number]
  wall: WallNode
  /** World XZ translation and yaw, for station queries in the wall's plan frame. */
  frame: [number, number, number]
  revision: string
}

/** The room topology's mitered footprints and the wall builder's cuts, in assembled world space. */
export function roomWallInputs(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
): RoomWallInput[] {
  const walls = queryNodes<WallNode>(nodes, { type: 'wall', parentId: levelId }).filter(
    (wall) => wall.start && wall.end,
  )
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const elevation = elevations.get(levelId)
  const building = elevation?.buildingId ? nodes[elevation.buildingId] : undefined
  const [x, y, z] = building?.type === 'building' ? building.position : [0, 0, 0]
  const yaw = building?.type === 'building' ? building.rotation[1] : 0
  const cos = Math.cos(yaw),
    sin = Math.sin(yaw)
  const base = y! + (elevation?.baseY ?? 0)
  const dependencies: AnyNode[] = [...queryNodes(nodes, { type: 'site' })]
  // Wall tops also depend on the upper storey's occupied footprint, including its
  // walls, zones and ceilings, and on legacy levels linked through building.children.
  const above = getLevelAbove(levelId, nodes as Record<AnyNodeId, AnyNode>)
  for (const id of [levelId, above?.id]) {
    if (!id) continue
    dependencies.push(nodes[id]!)
    dependencies.push(
      ...queryNodes(nodes, { type: ['wall', 'slab', 'zone', 'ceiling'], parentId: id }),
    )
  }
  const sources = [
    building,
    ...dependencies,
    ...walls.flatMap((wall) => (wall.children ?? []).map((id) => nodes[id])),
  ]
  // Immutable document identities are revision keys: do not serialize level child lists,
  // terrain grids or item manifests on an opening edit. Mutable headless records use values.
  const revision = JSON.stringify([
    base,
    nodeRecordVersion(nodes) === undefined ? sources : sources.map(dependencyRevision),
  ])
  const cached = levelCache.get(levelId)
  if (cached?.revision === revision) return cached.inputs
  const miters = getCachedLevelMiters(levelId, walls)
  const inputs = walls
    .filter((wall) => usesDocumentRoomGeometry(wall, nodes))
    .map((wall) => {
      const support = wallSupportForNodes(wall, nodes)
      const length = getWallCurveLength(wall)
      const angle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
      const wc = Math.cos(angle),
        ws = Math.sin(angle)
      // Extrusion stores wall-local vertices in Float32. Preserve its edge-cell decisions.
      const toWorld = ([px, pz]: Point): Point => {
        const dx = px - wall.start[0],
          dz = pz - wall.start[1]
        const lx = Math.fround(dx * wc + dz * ws),
          lz = Math.fround(-dx * ws + dz * wc)
        const qx = wall.start[0] + lx * wc - lz * ws,
          qz = wall.start[1] + lx * ws + lz * wc
        return [x! + qx * cos + qz * sin, z! - qx * sin + qz * cos]
      }
      const plan = getWallPlanFootprint(wall, miters).map((p): Point => [p.x, p.y])
      const footprint = plan.map(toWorld)
      const openings = (wall.children ?? []).flatMap((id) => {
        const opening = nodes[id]
        if (opening?.type !== 'door' && opening?.type !== 'window') return []
        const cut = getOpeningWallCut(wall, opening, nodes, support, miters)
        const size = getDoorOpeningSize(opening)
        const center = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
        return [
          {
            t0: Math.fround(center - size.width / 2) / length,
            t1: Math.fround(center + size.width / 2) / length,
            band: cut.band.map(toWorld),
            sill: base + cut.bottom,
            head: base + cut.top,
          },
        ]
      })
      const bottom = base + Math.min(support.elevation, support.baseElevation)
      const top: [number, number] = [0, 1].map(
        (t) =>
          base +
          support.elevation +
          Math.fround(
            getWallTop(wall, levelId, nodes as Record<AnyNodeId, AnyNode>, support.elevation, t) -
              support.elevation,
          ),
      ) as [number, number]
      const baseSpans = support.baseSegments.map((segment) => ({
        ...segment,
        elevation: base + Math.min(segment.elevation, support.elevation),
        endElevation: base + Math.min(segment.endElevation ?? segment.elevation, support.elevation),
      }))
      const emptyBands = baseSpans
        .filter((segment) => Math.min(segment.elevation, segment.endElevation) >= Math.max(...top))
        .map((segment) => ({ outer: wallOpeningBand(wall, segment.start, segment.end), holes: [] }))
      const mapFootprints = (
        emptyBands.length ? difference(plan, emptyBands).map((polygon) => polygon.outer) : [plan]
      ).map((ring) => ring.map(toWorld))
      const frame: RoomWallInput['frame'] = [x!, z!, yaw]
      return {
        id: wall.id,
        footprint,
        mapFootprints,
        baseSpans,
        openings,
        bottom,
        top,
        wall,
        frame,
        revision: JSON.stringify([footprint, baseSpans, openings, bottom, top]),
      }
    })
  levelCache.set(levelId, { revision, inputs })
  if (levelCache.size > 128) {
    const oldest = levelCache.keys().next().value!
    levelCache.delete(oldest)
  }
  return inputs
}

/** Parametric station at a world-space point, including curved walls. */
export function roomWallStation(input: RoomWallInput, x: number, z: number): number {
  const [tx, tz, yaw] = input.frame
  const cos = Math.cos(yaw),
    sin = Math.sin(yaw)
  const point: Point = [(x - tx) * cos - (z - tz) * sin, (x - tx) * sin + (z - tz) * cos]
  if (isCurvedWall(input.wall)) return getWallCurveStationAtPoint(input.wall, point)
  const { start, end } = input.wall
  const dx = end[0] - start[0],
    dz = end[1] - start[1]
  // Miters can extend beyond an endpoint; a cut ending there does not remove that extension.
  return ((point[0] - start[0]) * dx + (point[1] - start[1]) * dz) / (dx * dx + dz * dz)
}
