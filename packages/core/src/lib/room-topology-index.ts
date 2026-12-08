import { boundsLevel, levelBoundaries, verticalLevelIndexes } from '../intent/graph'
import type { SeparatorNode, WallNode } from '../schema'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import { getClampedWallCurveOffset, isCurvedWall } from '../systems/wall/wall-curve'
import { getWallPlanFootprint, type WallMiterData } from '../systems/wall/wall-footprint'
import { containsPoint, type Ring } from './polygon-boolean'
import {
  boundariesCross,
  junctionReach,
  type Point2D,
  pointFromTuple,
  polygonArea,
  TEE_REACH,
  WALL_JUNCTION_TOLERANCE,
} from './room-graph'

export type BoundaryNode = WallNode | SeparatorNode
export type BoundarySpan = {
  roomId: string
  boundaryId: string
  kind: 'wall' | 'separator'
  face: 'a' | 'b'
  t0: number
  t1: number
}
export type ExteriorBoundarySpan = Omit<BoundarySpan, 'roomId'> & { roomId: null }
export type LevelFootprintContext = {
  revision: number
  walls: ReadonlyMap<string, WallNode>
  wallFootprints: ReadonlyMap<string, Ring>
  miters?: WallMiterData
}
export type TopologyRoom = {
  id: string
  polygon: Ring
  holes: Ring[]
  spans: BoundarySpan[]
  context: LevelFootprintContext
}
export type LevelTopology = {
  revision: number
  rooms: TopologyRoom[]
  exteriorSpans: ExteriorBoundarySpan[]
  spansByBoundary: ReadonlyMap<string, BoundarySpan[]>
}

type SceneNodes = Record<string, any>
type Point = [number, number]

type IndexedRoom = {
  id: string
  referencePolygon: Ring
  polygon?: Point2D[]
  holes: Ring[]
  spans: BoundarySpan[]
  boundaryFaces: Array<{ wallId: WallNode['id'] }>
}

type Box = { minX: number; minY: number; maxX: number; maxY: number }

type IndexedLevelTopology<TRoom extends IndexedRoom> = {
  revision: number
  topology?: LevelTopology
  walls: Map<string, BoundaryNode>
  sampledByWallId: Map<string, Point[]>
  bboxByWallId: Map<string, Box>
  rooms: TRoom[]
  wallIdsByCell: Map<string, Set<string>>
  cellKeysByWallId: Map<string, string[]>
  cellEntries: number
  flat: boolean
}

export type IndexedTopologyDelta<TRoom extends IndexedRoom> = {
  strategy: 'indexed' | 'fallback'
  beforeRooms: TRoom[]
  currentRooms: TRoom[]
  allCurrentRooms: TRoom[]
  previousWalls: WallNode[]
  currentWalls: WallNode[]
  examinedWallIds: string[]
}

type RoomTopologyIndexOptions<TRoom extends IndexedRoom> = {
  includeSeparators?: boolean
  includeHoles?: boolean
  detectRooms: (walls: BoundaryNode[]) => TRoom[]
  sampleWall: (wall: BoundaryNode) => Point[]
  junctionTolerance: number
}

const CELL_SIZE = 2
const MAX_CELL_ENTRIES = 4096
const roomBoxCache = new WeakMap<object, Box>()

function roomBbox(room: IndexedRoom): Box {
  let box = roomBoxCache.get(room.referencePolygon)
  if (!box) {
    box = bboxOf(room.referencePolygon)
    roomBoxCache.set(room.referencePolygon, box)
  }
  return box
}

function indexedRoomArea(room: IndexedRoom): number {
  return Math.abs(polygonArea(room.polygon ?? room.referencePolygon.map(pointFromTuple)))
}

function bboxOf(points: Point[]): Box {
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const [x, y] of points) {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  return { minX, minY, maxX, maxY }
}

function expandedBbox(box: Box, margin: number): Box {
  return {
    minX: box.minX - margin,
    minY: box.minY - margin,
    maxX: box.maxX + margin,
    maxY: box.maxY + margin,
  }
}

function cellKeysForBbox(box: Box) {
  const minX = Math.floor(box.minX / CELL_SIZE)
  const maxX = Math.floor(box.maxX / CELL_SIZE)
  const minY = Math.floor(box.minY / CELL_SIZE)
  const maxY = Math.floor(box.maxY / CELL_SIZE)
  // Unsafe integer coordinates can make x += 1 stall even for a tiny bbox.
  if (
    ![minX, maxX, minY, maxY].every(Number.isSafeInteger) ||
    (maxX - minX + 1) * (maxY - minY + 1) > MAX_CELL_ENTRIES
  )
    return null
  const keys: string[] = []
  for (let x = minX; x <= maxX; x += 1) {
    for (let y = minY; y <= maxY; y += 1) {
      keys.push(`${x},${y}`)
    }
  }
  return keys
}

export function distanceToSegment(point: Point, segStart: Point, segEnd: Point) {
  const [px, py] = point
  const [x1, y1] = segStart
  const [x2, y2] = segEnd
  const dx = x2 - x1
  const dy = y2 - y1
  const lenSq = dx * dx + dy * dy

  if (lenSq < 0.0001) return Math.hypot(px - x1, py - y1)

  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq))
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

function roomUsesAnyWall(room: IndexedRoom, wallIds: ReadonlySet<string>) {
  return room.spans.some((span) => wallIds.has(span.boundaryId))
}

function sameIndexedWall(left: BoundaryNode | undefined, right: BoundaryNode | undefined) {
  if (!(left && right)) return left === right
  return (
    left.type === right.type &&
    left.parentId === right.parentId &&
    left.start[0] === right.start[0] &&
    left.start[1] === right.start[1] &&
    left.end[0] === right.end[0] &&
    left.end[1] === right.end[1] &&
    getClampedWallCurveOffset(left) === getClampedWallCurveOffset(right) &&
    (left.type === 'separator' ||
      (right.type === 'wall' &&
        left.thickness === right.thickness &&
        left.justification === right.justification))
  )
}

export class RoomTopologyIndex<TRoom extends IndexedRoom> {
  private readonly levels = new Map<string, IndexedLevelTopology<TRoom>>()
  private readonly queryMargin: number
  private readonly options: RoomTopologyIndexOptions<TRoom>
  private revision = 0

  constructor(options: RoomTopologyIndexOptions<TRoom>) {
    this.options = options
    this.queryMargin = Math.max(options.junctionTolerance, TEE_REACH) + 0.02
  }

  rebuild(nodes: SceneNodes) {
    this.levels.clear()
    const wallsByLevel = new Map<string, BoundaryNode[]>()
    for (const node of Object.values(nodes)) {
      if (!(this.isBoundary(node) && node.parentId)) continue
      const walls = wallsByLevel.get(node.parentId) ?? []
      walls.push(node)
      wallsByLevel.set(node.parentId, walls)
    }
    for (const [levelId, ids] of verticalLevelIndexes(nodes).boundingLevels) {
      const walls = wallsByLevel.get(levelId) ?? []
      for (const id of ids) {
        const node = nodes[id]
        if (this.isBoundary(node)) walls.push(node)
      }
      wallsByLevel.set(levelId, walls)
    }
    for (const [levelId, walls] of wallsByLevel) {
      this.levels.set(levelId, this.createLevel(walls))
    }
  }

  rebuildLevel(levelId: string, nodes: SceneNodes) {
    const level = this.createLevel(this.wallsForLevel(nodes, levelId))
    this.levels.set(levelId, level)
    return level
  }

  getLevelRooms(levelId: string): TRoom[] | undefined {
    return this.levels.get(levelId)?.rooms
  }

  applyWallDelta(
    levelId: string,
    changedWallIds: ReadonlySet<string>,
    beforeNodes: SceneNodes,
    currentNodes: SceneNodes,
  ): IndexedTopologyDelta<TRoom> {
    let strategy: IndexedTopologyDelta<TRoom>['strategy'] = 'indexed'
    let level = this.levels.get(levelId)
    if (!level) {
      level = this.rebuildLevel(levelId, beforeNodes)
      strategy = 'fallback'
    }
    for (const wallId of changedWallIds) {
      const cached = level.walls.get(wallId)
      const previous = beforeNodes[wallId]
      const previousWall =
        this.isBoundary(previous) && boundsLevel(beforeNodes, previous, levelId)
          ? previous
          : undefined
      if (!sameIndexedWall(cached, previousWall)) {
        level = this.rebuildLevel(levelId, beforeNodes)
        strategy = 'fallback'
        break
      }
    }

    const beforeComponentIds = this.connectedWallIds(level, changedWallIds)
    let examinedMinX = Number.POSITIVE_INFINITY
    let examinedMinY = Number.POSITIVE_INFINITY
    let examinedMaxX = Number.NEGATIVE_INFINITY
    let examinedMaxY = Number.NEGATIVE_INFINITY
    const includeBox = (box: Box | undefined) => {
      if (!box) return
      if (box.minX < examinedMinX) examinedMinX = box.minX
      if (box.minY < examinedMinY) examinedMinY = box.minY
      if (box.maxX > examinedMaxX) examinedMaxX = box.maxX
      if (box.maxY > examinedMaxY) examinedMaxY = box.maxY
    }
    for (const wallId of beforeComponentIds) includeBox(level.bboxByWallId.get(wallId))
    for (const wallId of changedWallIds) {
      const current = currentNodes[wallId]
      if (this.isBoundary(current) && boundsLevel(currentNodes, current, levelId)) {
        this.setWall(level, current)
      } else {
        this.removeWall(level, wallId)
      }
    }
    const currentSeedIds = new Set<string>(changedWallIds)
    for (const wallId of beforeComponentIds) {
      if (level.walls.has(wallId)) currentSeedIds.add(wallId)
    }
    const currentComponentIds = this.connectedWallIds(level, currentSeedIds)
    const examinedIds = new Set([...changedWallIds, ...beforeComponentIds, ...currentComponentIds])
    for (const wallId of examinedIds) includeBox(level.bboxByWallId.get(wallId))
    // Pull in any enclosing/enclosed disconnected components (courtyard/island holes)
    // whose rooms or walls overlap the changed region's bounding box.
    const margin = this.queryMargin
    for (;;) {
      const extraSeeds = new Set<string>()
      for (const room of level.rooms) {
        const box = roomBbox(room)
        const overlaps =
          examinedMinX <= examinedMaxX &&
          box.minX <= examinedMaxX + margin &&
          box.maxX >= examinedMinX - margin &&
          box.minY <= examinedMaxY + margin &&
          box.maxY >= examinedMinY - margin
        if (!overlaps && !roomUsesAnyWall(room, examinedIds)) continue
        for (const span of room.spans) {
          if (!examinedIds.has(span.boundaryId)) extraSeeds.add(span.boundaryId)
        }
      }
      if (examinedMinX <= examinedMaxX) {
        for (const [wallId, box] of level.bboxByWallId) {
          if (examinedIds.has(wallId)) continue
          if (
            box.minX <= examinedMaxX + margin &&
            box.maxX >= examinedMinX - margin &&
            box.minY <= examinedMaxY + margin &&
            box.maxY >= examinedMinY - margin
          ) {
            extraSeeds.add(wallId)
          }
        }
      }
      if (extraSeeds.size === 0) break
      const expanded = this.connectedWallIds(level, extraSeeds)
      let grew = false
      for (const wallId of extraSeeds) {
        if (!examinedIds.has(wallId)) {
          examinedIds.add(wallId)
          includeBox(level.bboxByWallId.get(wallId))
          grew = true
        }
      }
      for (const wallId of expanded) {
        if (!examinedIds.has(wallId)) {
          examinedIds.add(wallId)
          includeBox(level.bboxByWallId.get(wallId))
          grew = true
        }
      }
      if (!grew) break
    }
    const beforeRooms = level.rooms.filter((room) => roomUsesAnyWall(room, examinedIds))
    const previousWalls = this.wallsFromNodes(beforeNodes, levelId, examinedIds)
    const currentWalls = this.wallsFromNodes(currentNodes, levelId, examinedIds)
    const currentRooms = this.options.detectRooms(
      [...examinedIds].flatMap((id) => {
        const boundary = level.walls.get(id)
        return boundary ? [boundary] : []
      }),
    )
    const allCurrentRooms = [
      ...level.rooms.filter((room) => !roomUsesAnyWall(room, examinedIds)),
      ...currentRooms,
    ].sort((a, b) => indexedRoomArea(b) - indexedRoomArea(a))
    level.rooms = allCurrentRooms
    level.revision = ++this.revision
    level.topology = undefined

    return {
      strategy,
      beforeRooms,
      currentRooms,
      allCurrentRooms,
      previousWalls,
      currentWalls,
      examinedWallIds: [...examinedIds].sort(),
    }
  }

  private isBoundary(node: any): node is BoundaryNode {
    return (
      (node?.type === 'wall' && node.metadata?.roomBoundary !== false) ||
      (this.options.includeSeparators !== false && node?.type === 'separator')
    )
  }

  getLevelTopology(levelId: string): LevelTopology | undefined {
    const level = this.levels.get(levelId)
    if (!level) return
    if (level.topology) return level.topology
    const walls = [...level.walls.values()].filter((node): node is WallNode => node.type === 'wall')
    const miters = getCachedLevelMiters(levelId, walls)
    const context: LevelFootprintContext = {
      revision: level.revision,
      walls: new Map(walls.map((wall) => [wall.id, wall])),
      wallFootprints: new Map(
        walls.map((wall) => [
          wall.id,
          getWallPlanFootprint(wall, miters).map(({ x, y }): [number, number] => [x, y]),
        ]),
      ),
      miters,
    }
    const rooms = level.rooms
      .map(
        (room): TopologyRoom => ({
          id: room.id,
          polygon: room.referencePolygon,
          holes: room.holes,
          spans: room.spans,
          context,
        }),
      )
      .sort((a, b) => a.id.localeCompare(b.id))
    const spansByBoundary = new Map<string, BoundarySpan[]>()
    for (const room of rooms) {
      for (const span of room.spans) {
        const spans = spansByBoundary.get(span.boundaryId) ?? []
        spans.push(span)
        spansByBoundary.set(span.boundaryId, spans)
      }
    }
    const exteriorSpans: ExteriorBoundarySpan[] = []
    for (const boundary of [...level.walls.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      if (boundary.start[0] === boundary.end[0] && boundary.start[1] === boundary.end[1]) continue
      const spans = spansByBoundary.get(boundary.id) ?? []
      spans.sort(
        (a, b) => a.face.localeCompare(b.face) || a.t0 - b.t0 || a.roomId.localeCompare(b.roomId),
      )
      const cuts = [...new Set([0, 1, ...spans.flatMap((span) => [span.t0, span.t1])])].sort(
        (a, b) => a - b,
      )
      for (const face of ['a', 'b'] as const) {
        for (let i = 0; i < cuts.length - 1; i++) {
          const t0 = cuts[i]!,
            t1 = cuts[i + 1]!
          const mid = (t0 + t1) / 2
          if (!spans.some((span) => span.face === face && span.t0 <= mid && mid < span.t1)) {
            exteriorSpans.push({
              roomId: null,
              boundaryId: boundary.id,
              kind: boundary.type,
              face,
              t0,
              t1,
            })
          }
        }
      }
    }
    level.topology = { revision: level.revision, rooms, exteriorSpans, spansByBoundary }
    return level.topology
  }

  spansForWall(levelId: string, wallId: string): readonly BoundarySpan[] {
    return this.getLevelTopology(levelId)?.spansByBoundary.get(wallId) ?? []
  }

  roomAtPoint(levelId: string, point: Point): TopologyRoom | null {
    return (
      this.getLevelTopology(levelId)?.rooms.find((room) =>
        containsPoint([{ outer: room.polygon, holes: room.holes }], point),
      ) ?? null
    )
  }

  /** At a junction, intervals own their start; the final interval also owns t=1. */
  roomForWallHit(levelId: string, wallId: string, face: 'a' | 'b', t: number): TopologyRoom | null {
    const topology = this.getLevelTopology(levelId)
    const span = topology?.spansByBoundary
      .get(wallId)
      ?.find(
        (candidate) =>
          candidate.face === face &&
          t >= candidate.t0 &&
          (t < candidate.t1 || (t === 1 && candidate.t1 === 1)),
      )
    return topology?.rooms.find((room) => room.id === span?.roomId) ?? null
  }

  private wallsForLevel(nodes: SceneNodes, levelId: string) {
    return levelBoundaries(nodes, levelId).filter((node) => this.isBoundary(node))
  }

  private wallsFromNodes(nodes: SceneNodes, levelId: string, ids: ReadonlySet<string>) {
    return [...ids].flatMap((wallId) => {
      const node = nodes[wallId]
      return node?.type === 'wall' && boundsLevel(nodes, node, levelId) ? [node as WallNode] : []
    })
  }

  private createLevel(walls: BoundaryNode[]): IndexedLevelTopology<TRoom> {
    const level: IndexedLevelTopology<TRoom> = {
      revision: ++this.revision,
      walls: new Map(),
      sampledByWallId: new Map(),
      bboxByWallId: new Map(),
      rooms: this.options.detectRooms(walls),
      wallIdsByCell: new Map(),
      cellKeysByWallId: new Map(),
      cellEntries: 0,
      flat: false,
    }
    for (const wall of walls) this.setWall(level, wall)
    return level
  }

  private cellKeysForBox(box: Box) {
    return cellKeysForBbox(expandedBbox(box, this.queryMargin))
  }

  private removeWall(level: IndexedLevelTopology<TRoom>, wallId: string) {
    level.cellEntries -= level.cellKeysByWallId.get(wallId)?.length ?? 0
    for (const key of level.cellKeysByWallId.get(wallId) ?? []) {
      const ids = level.wallIdsByCell.get(key)
      ids?.delete(wallId)
      if (ids?.size === 0) level.wallIdsByCell.delete(key)
    }
    level.cellKeysByWallId.delete(wallId)
    level.sampledByWallId.delete(wallId)
    level.bboxByWallId.delete(wallId)
    level.walls.delete(wallId)
  }

  private setWall(level: IndexedLevelTopology<TRoom>, wall: BoundaryNode) {
    this.removeWall(level, wall.id)
    level.walls.set(wall.id, wall)
    const points = this.options.sampleWall(wall)
    const box = bboxOf(points)
    level.sampledByWallId.set(wall.id, points)
    level.bboxByWallId.set(wall.id, box)
    if (level.flat) return
    const keys = this.cellKeysForBox(box)
    if (!keys || level.cellEntries + keys.length > MAX_CELL_ENTRIES) {
      level.flat = true
      level.wallIdsByCell.clear()
      level.cellKeysByWallId.clear()
      level.cellEntries = 0
      return
    }
    level.cellEntries += keys.length
    level.cellKeysByWallId.set(wall.id, keys)
    for (const key of keys) {
      let ids = level.wallIdsByCell.get(key)
      if (!ids) {
        ids = new Set<string>()
        level.wallIdsByCell.set(key, ids)
      }
      ids.add(wall.id)
    }
  }

  private queryWalls(level: IndexedLevelTopology<TRoom>, wall: BoundaryNode) {
    if (level.flat) return level.walls.keys()
    const keys = level.cellKeysByWallId.get(wall.id)
    if (!keys) return level.walls.keys()
    if (keys.length === 1) return level.wallIdsByCell.get(keys[0]!) ?? []
    const ids = new Set<string>()
    for (let i = 0; i < keys.length; i++) {
      const cell = level.wallIdsByCell.get(keys[i]!)
      if (!cell) continue
      for (const id of cell) ids.add(id)
    }
    return ids
  }

  private wallsTouch(level: IndexedLevelTopology<TRoom>, left: BoundaryNode, right: BoundaryNode) {
    // Detection joins a wall end to another wall's body as far as the bodies can touch.
    const reach = Math.max(this.options.junctionTolerance, junctionReach(left, right))
    const leftBox = level.bboxByWallId.get(left.id)
    const rightBox = level.bboxByWallId.get(right.id)
    if (
      leftBox &&
      rightBox &&
      (leftBox.minX > rightBox.maxX + reach ||
        rightBox.minX > leftBox.maxX + reach ||
        leftBox.minY > rightBox.maxY + reach ||
        rightBox.minY > leftBox.maxY + reach)
    ) {
      return false
    }
    const leftPoints = level.sampledByWallId.get(left.id) ?? this.options.sampleWall(left)
    const rightPoints = level.sampledByWallId.get(right.id) ?? this.options.sampleWall(right)
    const touchesPolyline = (points: Point[], other: Point[]) => {
      const endpoints =
        points.length > 1
          ? [points[0]!, points[points.length - 1]!]
          : points.length
            ? [points[0]!]
            : []
      for (const endpoint of endpoints) {
        for (let index = 0; index < other.length - 1; index += 1) {
          if (distanceToSegment(endpoint, other[index]!, other[index + 1]!) <= reach) {
            return true
          }
        }
      }
      return false
    }
    if (touchesPolyline(leftPoints, rightPoints) || touchesPolyline(rightPoints, leftPoints)) {
      return true
    }
    if (
      leftBox &&
      rightBox &&
      (leftBox.minX > rightBox.maxX ||
        rightBox.minX > leftBox.maxX ||
        leftBox.minY > rightBox.maxY ||
        rightBox.minY > leftBox.maxY)
    ) {
      return false
    }
    // Fast exact crossing check for straight 2-point walls before falling back to curved sampling.
    if (
      leftPoints.length === 2 &&
      rightPoints.length === 2 &&
      !isCurvedWall(left) &&
      !isCurvedWall(right)
    ) {
      const p = leftPoints[0]!
      const rx = leftPoints[1]![0] - p[0]
      const ry = leftPoints[1]![1] - p[1]
      const q = rightPoints[0]!
      const ux = rightPoints[1]![0] - q[0]
      const uy = rightPoints[1]![1] - q[1]
      const denom = rx * uy - ry * ux
      if (Math.abs(denom) <= 1e-12) return false
      const t = ((q[0] - p[0]) * uy - (q[1] - p[1]) * ux) / denom
      if (t < 0 || t > 1) return false
      const v = ((q[0] - p[0]) * ry - (q[1] - p[1]) * rx) / denom
      if (v < 0 || v > 1) return false
      const leftLen = Math.hypot(rx, ry)
      const rightLen = Math.hypot(ux, uy)
      const margin = WALL_JUNCTION_TOLERANCE
      const along = t * leftLen
      const otherAlong = v * rightLen
      return (
        along > margin &&
        along < leftLen - margin &&
        otherAlong > margin &&
        otherAlong < rightLen - margin
      )
    }
    // Crossing walls share a component too: detection declines near-miss joins on a
    // wall that crosses another, so an incremental rebuild must see the same crossing.
    return boundariesCross(left, right)
  }

  private connectedWallIds(level: IndexedLevelTopology<TRoom>, seedIds: Iterable<string>) {
    const connected = new Set<string>()
    const totalWalls = level.walls.size
    const queue = [...seedIds]
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    do {
      while (queue.length > 0) {
        const wallId = queue.pop()!
        if (connected.has(wallId)) continue
        const wall = level.walls.get(wallId)
        if (!wall) continue
        connected.add(wallId)
        if (connected.size === totalWalls) return connected
        const box = level.bboxByWallId.get(wallId)
        if (box) {
          if (box.minX < minX) minX = box.minX
          if (box.minY < minY) minY = box.minY
          if (box.maxX > maxX) maxX = box.maxX
          if (box.maxY > maxY) maxY = box.maxY
        }
        for (const neighborId of this.queryWalls(level, wall)) {
          if (connected.has(neighborId)) continue
          const neighbor = level.walls.get(neighborId)
          if (neighbor && this.wallsTouch(level, wall, neighbor)) queue.push(neighborId)
        }
      }
      if (this.options.includeHoles === false || !connected.size || connected.size === totalWalls)
        break
      // Disconnected enclosures still share a face. Bounds conservatively expand
      // the affected component; extraction decides actual containment by booleans.
      for (const room of level.rooms) {
        const box = roomBbox(room)
        if (box.minX > maxX || box.maxX < minX || box.minY > maxY || box.maxY < minY) continue
        for (const span of room.spans) {
          if (!connected.has(span.boundaryId) && level.walls.has(span.boundaryId))
            queue.push(span.boundaryId)
        }
      }
    } while (queue.length > 0)
    return connected
  }
}
