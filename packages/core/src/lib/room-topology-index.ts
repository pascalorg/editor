import { boundsLevel, levelBoundaries, verticalLevelIndexes } from '../intent/level-index'
import { roomBoundaryKinds, roomBoundaryMode } from '../registry/room-boundaries'
import { queryNodes } from '../runtime/node-queries'
import { untracked } from '../runtime/reader'
import type { AnyNode, WallNode } from '../schema'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import { getClampedWallCurveOffset, isCurvedWall } from '../systems/wall/wall-curve'
import { getWallPlanFootprint, type WallMiterData } from '../systems/wall/wall-footprint'
import { containsPoint, type Ring } from './polygon-boolean'
import {
  boundariesCross,
  isCleanLocalBoundarySet,
  junctionReach,
  type Point2D,
  pointFromTuple,
  polygonArea,
  TEE_REACH,
  WALL_JUNCTION_TOLERANCE,
} from './room-graph'

export type BoundaryNode = Extract<AnyNode, Pick<WallNode, 'start' | 'end'>> &
  Pick<WallNode, 'curveOffset' | 'justification' | 'thickness'>
export type BoundarySpan = {
  roomId: string
  boundaryId: string
  /** Original kind for consumers displaying the boundary. Geometry uses mode. */
  kind: string
  mode: 'body' | 'line'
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

function pointKey(point: Point): string {
  return `${point[0].toFixed(3)},${point[1].toFixed(3)}`
}

function boxesOverlap(a: Box, b: Box, margin = 0): boolean {
  return (
    a.minX <= b.maxX + margin &&
    a.maxX >= b.minX - margin &&
    a.minY <= b.maxY + margin &&
    a.maxY >= b.minY - margin
  )
}

function boxesInteriorOverlap(a: Box, b: Box): boolean {
  return (
    a.minX < b.maxX - 1e-4 &&
    b.minX < a.maxX - 1e-4 &&
    a.minY < b.maxY - 1e-4 &&
    b.minY < a.maxY - 1e-4
  )
}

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

function firstHalfEdgeSpan(room: IndexedRoom): BoundarySpan | undefined {
  let best: BoundarySpan | undefined
  for (let i = 0; i < room.spans.length; i += 1) {
    const span = room.spans[i]!
    if (
      !best ||
      span.boundaryId.localeCompare(best.boundaryId) < 0 ||
      (span.boundaryId === best.boundaryId &&
        (span.t0 < best.t0 || (span.t0 === best.t0 && span.face < best.face)))
    ) {
      best = span
    }
  }
  return best
}

function compareRoomsByExtractionOrder(a: IndexedRoom, b: IndexedRoom): number {
  const areaDiff = indexedRoomArea(b) - indexedRoomArea(a)
  if (areaDiff !== 0) return areaDiff
  const sa = firstHalfEdgeSpan(a)
  const sb = firstHalfEdgeSpan(b)
  if (!sa || !sb) return a.id.localeCompare(b.id)
  return (
    sa.boundaryId.localeCompare(sb.boundaryId) ||
    sa.t0 - sb.t0 ||
    sa.face.localeCompare(sb.face) ||
    a.id.localeCompare(b.id)
  )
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

function roomReferenceNetArea(room: IndexedRoom): number {
  let total = Math.abs(polygonArea(room.referencePolygon.map(pointFromTuple)))
  for (const hole of room.holes) {
    total -= Math.abs(polygonArea(hole.map(pointFromTuple)))
  }
  return total
}

function mergeSpanIntervals(raw: Array<[number, number]> | undefined): Array<[number, number]> {
  if (!raw || raw.length === 0) return []
  const sorted = raw.length > 1 ? [...raw].sort((a, b) => a[0] - b[0] || a[1] - b[1]) : [raw[0]!]
  const merged: Array<[number, number]> = [[sorted[0]![0], sorted[0]![1]]]
  for (let i = 1; i < sorted.length; i += 1) {
    const [t0, t1] = sorted[i]!
    const last = merged[merged.length - 1]!
    if (t0 <= last[1] + 1e-4) {
      if (t1 > last[1]) last[1] = t1
    } else {
      merged.push([t0, t1])
    }
  }
  return merged
}

function buildWallFaceIntervals(rooms: Iterable<IndexedRoom>) {
  const raw = new Map<string, Array<[number, number]>>()
  for (const room of rooms) {
    for (const span of room.spans) {
      const key = `${span.boundaryId}:${span.face}`
      let list = raw.get(key)
      if (!list) {
        list = []
        raw.set(key, list)
      }
      list.push([span.t0, span.t1])
    }
  }
  const merged = new Map<string, Array<[number, number]>>()
  for (const [key, list] of raw) merged.set(key, mergeSpanIntervals(list))
  return merged
}

function coversFullSpan(intervals: ReadonlyArray<[number, number]> | undefined): boolean {
  if (intervals?.length !== 1) return false
  const [t0, t1] = intervals[0]!
  return t0 <= 1e-4 && t1 >= 1 - 1e-4
}

function intervalsEqual(
  left: ReadonlyArray<[number, number]> | undefined,
  right: ReadonlyArray<[number, number]> | undefined,
): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (Math.abs(a[i]![0] - b[i]![0]) > 1e-4 || Math.abs(a[i]![1] - b[i]![1]) > 1e-4) return false
  }
  return true
}

function sameIndexedWall(left: BoundaryNode | undefined, right: BoundaryNode | undefined) {
  if (!(left && right)) return left === right
  return (
    roomBoundaryMode(left) === roomBoundaryMode(right) &&
    left.parentId === right.parentId &&
    left.start[0] === right.start[0] &&
    left.start[1] === right.start[1] &&
    left.end[0] === right.end[0] &&
    left.end[1] === right.end[1] &&
    getClampedWallCurveOffset(left) === getClampedWallCurveOffset(right) &&
    (roomBoundaryMode(left) === 'line' ||
      (roomBoundaryMode(right) === 'body' &&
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
    for (const node of queryNodes(nodes, { type: roomBoundaryKinds() })) {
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

  rebuildLevel(
    levelId: string,
    nodes: SceneNodes,
    delta?: { beforeNodes: SceneNodes; changedWallIds: ReadonlySet<string> },
  ) {
    if (delta?.changedWallIds.size && this.levels.has(levelId)) {
      this.applyWallDelta(levelId, delta.changedWallIds, delta.beforeNodes, nodes)
      return this.levels.get(levelId)!
    }
    const level = this.createLevel(this.wallsForLevel(nodes, levelId))
    this.levels.set(levelId, level)
    return level
  }

  removeLevel(levelId: string) {
    this.levels.delete(levelId)
  }

  getLevelRooms(levelId: string): TRoom[] | undefined {
    return this.levels.get(levelId)?.rooms
  }

  getAllLevelRooms(): Map<string, TRoom[]> {
    const out = new Map<string, TRoom[]>()
    for (const [levelId, level] of this.levels) out.set(levelId, level.rooms)
    return out
  }

  hasLevel(levelId: string): boolean {
    return this.levels.has(levelId)
  }

  getLevelWallIds(levelId: string): Iterable<string> | undefined {
    return this.levels.get(levelId)?.walls.keys()
  }

  /**
   * Synchronize a level from an explicit boundary list without needing a full SceneNodes map,
   * reusing local room-subgraph extraction whenever only a subset of boundaries changed.
   */
  syncBoundaries(levelId: string, boundaries: readonly BoundaryNode[]): TRoom[] {
    const currentById = new Map<string, BoundaryNode>()
    for (const boundary of boundaries) {
      if (this.isBoundary(boundary)) currentById.set(boundary.id, boundary)
    }
    const level = this.levels.get(levelId)
    if (!level) {
      const created = this.createLevel([...currentById.values()])
      this.levels.set(levelId, created)
      return created.rooms
    }
    const changedWallIds = new Set<string>()
    for (const [id, boundary] of currentById) {
      if (!sameIndexedWall(level.walls.get(id), boundary)) changedWallIds.add(id)
    }
    for (const id of level.walls.keys()) {
      if (!currentById.has(id)) changedWallIds.add(id)
    }
    if (changedWallIds.size === 0) return level.rooms
    const resolveCurrent = (id: string) => currentById.get(id)
    const beforeSnapshotWalls = new Map<string, BoundaryNode>()
    const beforeTouched = new Set<string>()
    const changedBoxes: Box[] = []
    if (!level.flat && level.rooms.length > 1) {
      for (const wallId of changedWallIds) {
        const wall = level.walls.get(wallId)
        if (!wall) continue
        beforeSnapshotWalls.set(wallId, wall)
        const box = level.bboxByWallId.get(wallId)
        if (box) changedBoxes.push(box)
        for (const neighborId of this.queryWalls(level, wall)) {
          if (neighborId === wallId || changedWallIds.has(neighborId)) continue
          const neighbor = level.walls.get(neighborId)
          if (neighbor && this.wallsTouch(level, wall, neighbor, this.queryMargin))
            beforeTouched.add(neighborId)
        }
      }
      for (const wallId of changedWallIds) {
        const current = resolveCurrent(wallId)
        if (current) this.setWall(level, current)
        else this.removeWall(level, wallId)
      }
      const afterTouched = new Set<string>()
      for (const wallId of changedWallIds) {
        const wall = level.walls.get(wallId)
        if (!wall) continue
        const box = level.bboxByWallId.get(wallId)
        if (box) changedBoxes.push(box)
        for (const neighborId of this.queryWalls(level, wall)) {
          if (neighborId === wallId || changedWallIds.has(neighborId)) continue
          const neighbor = level.walls.get(neighborId)
          if (neighbor && this.wallsTouch(level, wall, neighbor, this.queryMargin))
            afterTouched.add(neighborId)
        }
      }
      const localDelta = this.tryLocalWallDelta(
        level,
        levelId,
        changedWallIds,
        beforeSnapshotWalls,
        beforeTouched,
        afterTouched,
        changedBoxes,
        null,
        null,
      )
      if (localDelta) return localDelta.allCurrentRooms
      for (const wallId of changedWallIds) {
        const prev = beforeSnapshotWalls.get(wallId)
        if (prev) this.setWall(level, prev)
        else this.removeWall(level, wallId)
      }
    }
    const created = this.createLevel([...currentById.values()])
    this.levels.set(levelId, created)
    return created.rooms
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

    const beforeSnapshotWalls = new Map<string, BoundaryNode>()
    const beforeTouched = new Set<string>()
    const changedBoxes: Box[] = []
    const canTryLocal = strategy === 'indexed' && !level.flat && level.rooms.length > 1
    if (canTryLocal) {
      for (const wallId of changedWallIds) {
        const wall = level.walls.get(wallId)
        if (!wall) continue
        beforeSnapshotWalls.set(wallId, wall)
        const box = level.bboxByWallId.get(wallId)
        if (box) changedBoxes.push(box)
        for (const neighborId of this.queryWalls(level, wall)) {
          if (neighborId === wallId || changedWallIds.has(neighborId)) continue
          const neighbor = level.walls.get(neighborId)
          if (neighbor && this.wallsTouch(level, wall, neighbor, this.queryMargin))
            beforeTouched.add(neighborId)
        }
      }
      // Compute beforeComponentIds lazily only if local extraction cannot seal the edit.
      for (const wallId of changedWallIds) {
        const current = currentNodes[wallId]
        if (this.isBoundary(current) && boundsLevel(currentNodes, current, levelId)) {
          this.setWall(level, current)
        } else {
          this.removeWall(level, wallId)
        }
      }
      const afterTouched = new Set<string>()
      for (const wallId of changedWallIds) {
        const wall = level.walls.get(wallId)
        if (!wall) continue
        const box = level.bboxByWallId.get(wallId)
        if (box) changedBoxes.push(box)
        for (const neighborId of this.queryWalls(level, wall)) {
          if (neighborId === wallId || changedWallIds.has(neighborId)) continue
          const neighbor = level.walls.get(neighborId)
          if (neighbor && this.wallsTouch(level, wall, neighbor, this.queryMargin))
            afterTouched.add(neighborId)
        }
      }
      const localDelta = this.tryLocalWallDelta(
        level,
        levelId,
        changedWallIds,
        beforeSnapshotWalls,
        beforeTouched,
        afterTouched,
        changedBoxes,
        beforeNodes,
        currentNodes,
      )
      if (localDelta) return localDelta
      // Restore before-walls temporarily only long enough to gather beforeComponentIds on fallback.
      for (const wallId of changedWallIds) {
        const prev = beforeSnapshotWalls.get(wallId)
        if (prev) this.setWall(level, prev)
        else this.removeWall(level, wallId)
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
      [...examinedIds]
        .sort((a, b) => a.localeCompare(b))
        .flatMap((id) => {
          const boundary = level.walls.get(id)
          return boundary ? [boundary] : []
        }),
    )
    const allCurrentRooms = [
      ...level.rooms.filter((room) => !roomUsesAnyWall(room, examinedIds)),
      ...currentRooms,
    ].sort(compareRoomsByExtractionOrder)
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

  private tryLocalWallDelta(
    level: IndexedLevelTopology<TRoom>,
    levelId: string,
    changedWallIds: ReadonlySet<string>,
    beforeSnapshotWalls: ReadonlyMap<string, BoundaryNode>,
    beforeTouched: ReadonlySet<string>,
    afterTouched: ReadonlySet<string>,
    changedBoxes: readonly Box[],
    beforeNodes: SceneNodes | null,
    currentNodes: SceneNodes | null,
  ): IndexedTopologyDelta<TRoom> | null {
    if (changedBoxes.length === 0 || level.flat) return null
    const margin = this.queryMargin
    const overlapsAnyChangedBox = (box: Box) =>
      changedBoxes.some((changedBox) => boxesOverlap(box, changedBox, margin))
    const directWallIds = new Set<string>([...changedWallIds, ...beforeTouched, ...afterTouched])
    const dirtyRooms = new Set<TRoom>()
    for (const room of level.rooms) {
      if (roomUsesAnyWall(room, directWallIds) || overlapsAnyChangedBox(roomBbox(room))) {
        dirtyRooms.add(room)
      }
    }
    if (dirtyRooms.size === 0 || dirtyRooms.size >= level.rooms.length) return null

    // Expand dirtyRooms to any room whose interior overlaps a dirty room (courtyard/island nesting).
    let grew = true
    while (grew) {
      grew = false
      for (const room of level.rooms) {
        if (dirtyRooms.has(room)) continue
        const box = roomBbox(room)
        for (const dirty of dirtyRooms) {
          if (boxesInteriorOverlap(box, roomBbox(dirty))) {
            dirtyRooms.add(room)
            grew = true
            break
          }
        }
      }
    }
    if (dirtyRooms.size >= level.rooms.length) return null

    // Every changed wall that existed before must be strictly interior-sealed inside dirtyRooms
    // (both faces fully covered [0, 1]); exterior/exposed wall edits fall back so they cannot
    // open or close non-room chases, alcoves, or courtyards beyond the local patch.
    const beforeDirtyIntervals = buildWallFaceIntervals(dirtyRooms)
    for (const wallId of changedWallIds) {
      if (beforeSnapshotWalls.has(wallId)) {
        if (
          !coversFullSpan(beforeDirtyIntervals.get(`${wallId}:a`)) ||
          !coversFullSpan(beforeDirtyIntervals.get(`${wallId}:b`))
        ) {
          return null
        }
      } else if (afterTouched.size === 0) {
        return null
      }
    }

    const dirtyRoomWallIds = new Set<string>()
    for (const room of dirtyRooms) {
      for (const span of room.spans) dirtyRoomWallIds.add(span.boundaryId)
    }
    // Seal check: no changed wall may now touch a wall outside dirtyRooms' boundary (e.g. a free
    // exterior wall that could close a new courtyard face outside the local patch).
    for (const wallId of afterTouched) {
      if (!dirtyRoomWallIds.has(wallId) && !beforeTouched.has(wallId)) return null
    }

    const untouchedRooms = level.rooms.filter((room) => !dirtyRooms.has(room))
    const untouchedWallIds = new Set<string>()
    for (const room of untouchedRooms) {
      for (const span of room.spans) untouchedWallIds.add(span.boundaryId)
    }

    // Core walls: direct changed/touched walls, all walls of dirtyRooms, plus any non-untouched-room
    // walls (e.g. dangling/island walls) overlapping dirtyRooms' bboxes.
    const coreWallIds = new Set<string>([...directWallIds, ...dirtyRoomWallIds])
    const dirtyBoxes = [...dirtyRooms].map((room) => roomBbox(room))
    for (const [wallId, box] of level.bboxByWallId) {
      if (coreWallIds.has(wallId)) continue
      if (overlapsAnyChangedBox(box)) return null
      if (untouchedWallIds.has(wallId)) continue
      if (dirtyBoxes.some((roomBox) => boxesOverlap(box, roomBox, margin))) {
        coreWallIds.add(wallId)
      }
    }

    // 1-hop collar walls within full snap reach (or crossing) coreWalls preserve exact T-junction
    // splits and crossings on the perimeter of dirtyRooms without pulling in the whole floor plan.
    const collarWallIds = new Set<string>()
    for (const wallId of coreWallIds) {
      const wall = level.walls.get(wallId)
      if (!wall) continue
      for (const neighborId of this.queryWalls(level, wall)) {
        if (coreWallIds.has(neighborId) || collarWallIds.has(neighborId)) continue
        const neighbor = level.walls.get(neighborId)
        if (neighbor && this.wallsTouch(level, wall, neighbor, margin))
          collarWallIds.add(neighborId)
      }
    }

    const subWallIds = new Set<string>([...coreWallIds, ...collarWallIds])
    if (subWallIds.size >= level.walls.size) return null

    // Guard against an omitted wall bending a collar wall (off-line interior split or curve split)
    // or altering a separator collar vertex's `wallEndpoint` flag.
    for (const wallId of collarWallIds) {
      const wall = level.walls.get(wallId)
      const pts = level.sampledByWallId.get(wallId)
      const wallBox = level.bboxByWallId.get(wallId)
      if (!(wall && pts)) continue
      const curved = isCurvedWall(wall)
      const wallStartKey = pointKey(wall.start)
      const wallEndKey = pointKey(wall.end)
      const tol = roomBoundaryMode(wall) === 'line' ? 1e-6 : this.options.junctionTolerance
      for (const neighborId of this.queryWalls(level, wall)) {
        if (subWallIds.has(neighborId)) continue
        const omitted = level.walls.get(neighborId)
        const omittedBox = level.bboxByWallId.get(neighborId)
        if (!omitted) continue
        if (
          wallBox &&
          omittedBox &&
          !boxesOverlap(wallBox, omittedBox, this.options.junctionTolerance + 1e-4)
        )
          continue
        for (const pt of [omitted.start, omitted.end] as const) {
          const pk = pointKey(pt)
          if (pk === wallStartKey || pk === wallEndKey) {
            if (roomBoundaryMode(wall) === 'line' && roomBoundaryMode(omitted) === 'body')
              return null
            continue
          }
          if (
            Math.hypot(pt[0] - wall.start[0], pt[1] - wall.start[1]) <=
              this.options.junctionTolerance ||
            Math.hypot(pt[0] - wall.end[0], pt[1] - wall.end[1]) <= this.options.junctionTolerance
          ) {
            continue
          }
          let minDist = Number.POSITIVE_INFINITY
          for (let i = 0; i < pts.length - 1; i += 1) {
            const d = distanceToSegment(pt, pts[i]!, pts[i + 1]!)
            if (d < minDist) minDist = d
          }
          if (minDist <= tol && (curved || minDist > 1e-6)) return null
        }
      }
    }

    // Build half-edge occupancy map of untouched rooms on subWallIds so any accidental face
    // closed by collarWalls on the untouched side is discarded in favor of exact untouchedRooms.
    const untouchedSpansByWall = new Map<
      string,
      Array<{ face: 'a' | 'b'; t0: number; t1: number }>
    >()
    for (const room of untouchedRooms) {
      for (const span of room.spans) {
        if (!subWallIds.has(span.boundaryId)) continue
        let list = untouchedSpansByWall.get(span.boundaryId)
        if (!list) {
          list = []
          untouchedSpansByWall.set(span.boundaryId, list)
        }
        list.push({ face: span.face, t0: span.t0, t1: span.t1 })
      }
    }

    // Reject off-line T-junction bends on unchanged exterior perimeter walls (which could alter
    // an exterior chase or alcove outside dirtyRooms).
    for (const wallId of dirtyRoomWallIds) {
      if (changedWallIds.has(wallId)) continue
      if (!(beforeTouched.has(wallId) || afterTouched.has(wallId))) continue
      const untouchedOnWall = untouchedSpansByWall.get(wallId)
      const beforeA = beforeDirtyIntervals.get(`${wallId}:a`)
      const beforeB = beforeDirtyIntervals.get(`${wallId}:b`)
      const hasUntouchedA = untouchedOnWall?.some((s) => s.face === 'a') ?? false
      const hasUntouchedB = untouchedOnWall?.some((s) => s.face === 'b') ?? false
      const hasExposedFace =
        (!coversFullSpan(beforeA) && !hasUntouchedA) || (!coversFullSpan(beforeB) && !hasUntouchedB)
      if (!hasExposedFace) continue
      const pts = level.sampledByWallId.get(wallId)
      if (!pts) continue
      for (const changedId of changedWallIds) {
        for (const candidate of [beforeSnapshotWalls.get(changedId), level.walls.get(changedId)]) {
          if (!candidate) continue
          for (const pt of [candidate.start, candidate.end] as const) {
            let minDist = Number.POSITIVE_INFINITY
            for (let i = 0; i < pts.length - 1; i += 1) {
              const d = distanceToSegment(pt, pts[i]!, pts[i + 1]!)
              if (d < minDist) minDist = d
            }
            if (minDist > 1e-6 && minDist <= this.options.junctionTolerance) return null
          }
        }
      }
    }

    const beforeSubBoundaries: BoundaryNode[] = []
    const subBoundaries: BoundaryNode[] = []
    for (const id of subWallIds) {
      const beforeBoundary = changedWallIds.has(id)
        ? beforeSnapshotWalls.get(id)
        : level.walls.get(id)
      if (beforeBoundary) beforeSubBoundaries.push(beforeBoundary)
      const boundary = level.walls.get(id)
      if (boundary) subBoundaries.push(boundary)
    }
    beforeSubBoundaries.sort((a, b) => a.id.localeCompare(b.id))
    subBoundaries.sort((a, b) => a.id.localeCompare(b.id))

    // Both before and after local subgraphs must be clean exact-junction graphs (no loose ends
    // within snap reach, no crossings, no doubled split spans). Otherwise omitted walls in the
    // same component can change near-miss junctions, `joined` pair deduplication, or
    // `keepPlainRoomsWhereLost` group outcomes.
    if (!isCleanLocalBoundarySet(beforeSubBoundaries) || !isCleanLocalBoundarySet(subBoundaries)) {
      return null
    }

    const rawCurrentRooms = this.options.detectRooms(subBoundaries)
    const currentRooms = rawCurrentRooms.filter((room) => {
      for (const span of room.spans) {
        const occupied = untouchedSpansByWall.get(span.boundaryId)
        if (!occupied) continue
        for (const existing of occupied) {
          if (
            existing.face === span.face &&
            Math.min(span.t1, existing.t1) - Math.max(span.t0, existing.t0) > 1e-4
          ) {
            return false
          }
        }
      }
      return true
    })
    for (const currentRoom of currentRooms) {
      for (const span of currentRoom.spans) {
        if (!coreWallIds.has(span.boundaryId)) return null
      }
      const currentBox = roomBbox(currentRoom)
      for (const untouched of untouchedRooms) {
        if (boxesInteriorOverlap(currentBox, roomBbox(untouched))) return null
      }
    }

    // Post-edit sealing and area conservation: every surviving changed wall must remain
    // interior-sealed (both faces covered [0, 1]), every unchanged wall of dirtyRooms must keep
    // its exact covered face intervals, and net reference area must be conserved.
    const afterCurrentIntervals = buildWallFaceIntervals(currentRooms)
    for (const wallId of changedWallIds) {
      if (!level.walls.has(wallId)) continue
      if (
        !coversFullSpan(afterCurrentIntervals.get(`${wallId}:a`)) ||
        !coversFullSpan(afterCurrentIntervals.get(`${wallId}:b`))
      ) {
        return null
      }
    }
    for (const wallId of dirtyRoomWallIds) {
      if (changedWallIds.has(wallId)) continue
      if (
        !intervalsEqual(
          beforeDirtyIntervals.get(`${wallId}:a`),
          afterCurrentIntervals.get(`${wallId}:a`),
        ) ||
        !intervalsEqual(
          beforeDirtyIntervals.get(`${wallId}:b`),
          afterCurrentIntervals.get(`${wallId}:b`),
        )
      ) {
        return null
      }
    }
    let beforeNetArea = 0
    for (const room of dirtyRooms) beforeNetArea += roomReferenceNetArea(room)
    let afterNetArea = 0
    for (const room of currentRooms) afterNetArea += roomReferenceNetArea(room)
    if (Math.abs(afterNetArea - beforeNetArea) > 1e-3) return null

    const beforeRooms = [...dirtyRooms]
    const allCurrentRooms = [...untouchedRooms, ...currentRooms].sort(compareRoomsByExtractionOrder)
    level.rooms = allCurrentRooms
    level.revision = ++this.revision
    level.topology = undefined

    return {
      strategy: 'indexed',
      beforeRooms,
      currentRooms,
      allCurrentRooms,
      previousWalls: beforeNodes ? this.wallsFromNodes(beforeNodes, levelId, subWallIds) : [],
      currentWalls: currentNodes ? this.wallsFromNodes(currentNodes, levelId, subWallIds) : [],
      examinedWallIds: [...subWallIds].sort(),
    }
  }

  private isBoundary(node: any): node is BoundaryNode {
    const mode = roomBoundaryMode(node)
    return mode === 'body'
      ? node.metadata?.roomBoundary !== false
      : mode === 'line' && this.options.includeSeparators !== false
  }

  getLevelTopology(levelId: string): LevelTopology | undefined {
    const level = this.levels.get(levelId)
    if (!level) return
    if (level.topology) return level.topology
    const walls = [...level.walls.values()].filter(
      (node): node is WallNode => roomBoundaryMode(node) === 'body',
    )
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
              mode: roomBoundaryMode(boundary)!,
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
      return roomBoundaryMode(node) === 'body' && boundsLevel(nodes, node, levelId) ? [node] : []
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
    // Store the underlying plain node so tracked reader proxies cannot outlive their scene.
    const raw = untracked(wall)
    this.removeWall(level, raw.id)
    level.walls.set(raw.id, raw)
    const points = this.options.sampleWall(wall)
    const box = bboxOf(points)
    level.sampledByWallId.set(raw.id, points)
    level.bboxByWallId.set(raw.id, box)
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
    level.cellKeysByWallId.set(raw.id, keys)
    for (const key of keys) {
      let ids = level.wallIdsByCell.get(key)
      if (!ids) {
        ids = new Set<string>()
        level.wallIdsByCell.set(key, ids)
      }
      ids.add(raw.id)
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

  private wallsTouch(
    level: IndexedLevelTopology<TRoom>,
    left: BoundaryNode,
    right: BoundaryNode,
    overrideReach?: number,
  ) {
    // Detection joins a wall end to another wall's body as far as the bodies can touch.
    const reach =
      overrideReach ?? Math.max(this.options.junctionTolerance, junctionReach(left, right))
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
