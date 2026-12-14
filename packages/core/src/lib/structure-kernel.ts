import { levelBoundaries, verticalLevelIndexes } from '../intent/graph'
import { queryNodes } from '../runtime/node-queries'
import { hasImmutableNodeBase } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId, SeparatorNode, WallNode } from '../schema'
import { CeilingNode } from '../schema/nodes/ceiling'
import { SlabNode } from '../schema/nodes/slab'
import type { SurfacePaintRegion } from '../schema/nodes/surface-paint-region'
import type { ZoneNode } from '../schema/nodes/zone'
import { CEILING_CLAMP_MARGIN, ceilingClampBounds, getStoredLevelHeight } from '../services/storey'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import { calculateLevelMiters, getWallPlanFootprint } from '../systems/wall/wall-footprint'
import { omitUndefined } from '../utils/omit-undefined'
import { absorbWallSeparators } from './absorb-wall-separators'
import { partitionCeilingChildren } from './ceiling-children'
import { resolvedFootprintPlane } from './floor-foundation-datum'
import { type FloorOpeningIndex, openingsForSurface } from './floor-opening-intent'
import { floorPlateId } from './floor-plate-id'
import { buildFloorPlates, type FloorPlatePreviewCache, warnPlateFailure } from './floor-plates'
import { floorRoomFaces } from './floor-room-faces'
import { type FloorStepOverride, remapFloorStepOverrideKeys } from './floor-step-finish'
import { newZone } from './new-zone'
import { isOutdoorRoom, nextOutdoorRoomName, OUTDOOR_ROOM_DEFAULTS } from './outdoor-room'
import { replacementPlateFor } from './plate-reference'
import {
  area,
  containsPoint,
  difference,
  intersection,
  type Polygon,
  type Ring,
  union,
} from './polygon-boolean'
import { polygonInteriorPoint } from './polygon-label'
import { reconcilePorchFraming } from './porch-framing-sync'
import { railingFencedRoomIds, railingWallIds } from './railing-rooms'
import { type ExtractedRoom, pointFromTuple } from './room-graph'
import { roomNameAllocator } from './room-name'
import type { BoundarySpan } from './room-topology-index'
import {
  adoptableFace,
  compareAdoptionFits,
  compareExistingRooms,
  existingRoomFace,
  type ZoneFaceFit,
  zoneFaceFits,
} from './room-zone-adoption'

export const ORPHAN_MERGE_COVERAGE_THRESHOLD = 0.6

const parsedSlabCache = new WeakMap<SlabNode, SlabNode>()
function parseSlabCached(slab: SlabNode, immutable: boolean): SlabNode {
  if (!immutable || !Object.isFrozen(slab)) return SlabNode.parse(slab)
  const cached = parsedSlabCache.get(slab)
  if (cached) return cached
  const parsed = SlabNode.parse(slab)
  parsedSlabCache.set(slab, parsed)
  return parsed
}

export type SceneNodes = Readonly<Record<string, AnyNode>>
export type NodePatch =
  | { op: 'create'; node: AnyNode }
  | { op: 'update'; id: AnyNodeId; data: Partial<AnyNode> }
  | { op: 'delete'; id: AnyNodeId }
export type StructureEvent = {
  type: 'created' | 'adopted' | 'opened' | 'reopened' | 'retired'
  zoneId: string
  survivorId?: string
}
export type StructureRoom = {
  zoneId: ZoneNode['id']
  polygon: Ring
  holes: Ring[]
  clear: Polygon
  spans: BoundarySpan[]
}
export type LevelStructureSnapshot = { levelId: string; rooms: StructureRoom[] }
export type LevelStructureMetrics = {
  levelId: string
  totalRooms: number
  retainedRooms: number
  recomputedRooms: number
}

// A preview owns this baseline for its lifetime. A document change creates a new preview.
type StructurePreviewBaseline = {
  topology: string
  slabs: SlabNode[]
  floors: FloorPlatePreviewCache
  rooms: Map<string, { room: StructureRoom; walls: string }>
}

function topologyKey(rooms: readonly ExtractedRoom[]) {
  return JSON.stringify(
    rooms
      .map((room) =>
        [
          ...new Set(room.spans.map((span) => `${span.kind}:${span.boundaryId}:${span.face}`)),
        ].sort(),
      )
      .map((ids) => JSON.stringify(ids))
      .sort(),
  )
}

function roomWallsKey(
  room: ExtractedRoom,
  nodes: SceneNodes,
  footprints: ReadonlyMap<string, Ring>,
) {
  return JSON.stringify(
    [...new Set(room.spans.filter((span) => span.kind === 'wall').map((span) => span.boundaryId))]
      .sort()
      .map((id) => [id, footprints.get(id), (nodes[id] as WallNode | undefined)?.height]),
  )
}

function compareIds(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

function footprint(node: { polygon: Ring; holes?: Ring[] }): Polygon {
  return { outer: node.polygon, holes: node.holes ?? [] }
}

type BBox = readonly [number, number, number, number]

function ringBox(ring: Ring): BBox {
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const [x, y] of ring) {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  return [minX, minY, maxX, maxY]
}

function boxesOverlap(a: BBox, b: BBox): boolean {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
}

function ringsEqual(a: Ring, b: Ring): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false
  }
  return true
}

function holesEqual(a: readonly Ring[], b: readonly Ring[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!ringsEqual(a[i]!, b[i]!)) return false
  }
  return true
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a) return b.length === 0
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function polygonsEqual(a: Polygon, b: Polygon): boolean {
  if (!ringsEqual(a.outer, b.outer)) return false
  return holesEqual(a.holes, b.holes)
}

function ringKey(ring: Ring): string {
  let out = ''
  for (const [x, y] of ring) out += `${x},${y};`
  return out
}

function polygonKey(polygon: Polygon): string {
  if (!polygon.holes.length) return ringKey(polygon.outer)
  let out = ringKey(polygon.outer)
  for (const hole of polygon.holes) out += `|${ringKey(hole)}`
  return out
}

function isFrozenRing(ring: Ring): boolean {
  if (!Object.isFrozen(ring)) return false
  for (let i = 0; i < ring.length; i += 1) {
    if (!Object.isFrozen(ring[i])) return false
  }
  return true
}

function isFrozenPolygonGeometry(outer: Ring, holes?: readonly Ring[]): boolean {
  if (!isFrozenRing(outer)) return false
  if (!holes || holes.length === 0) return true
  if (!Object.isFrozen(holes)) return false
  for (let i = 0; i < holes.length; i += 1) {
    if (!isFrozenRing(holes[i]!)) return false
  }
  return true
}

const GEOMETRY_CACHE_LIMIT = 512
const clearPolygonCache = new Map<string, Polygon>()
const ceilingSurfaceCache = new Map<string, Polygon[]>()

function cachedClearPolygon(
  polygon: Polygon,
  boundaryWallIds: readonly string[],
  wallFootprints: ReadonlyMap<string, Ring>,
): Polygon {
  const footprints: Ring[] = []
  let key = polygonKey(polygon)
  for (const id of boundaryWallIds) {
    const fp = wallFootprints.get(id)
    if (!fp) continue
    footprints.push(fp)
    key += `#${ringKey(fp)}`
  }
  if (!footprints.length) return polygon
  const hit = clearPolygonCache.get(key)
  if (hit) {
    clearPolygonCache.delete(key)
    clearPolygonCache.set(key, hit)
    return hit
  }
  const clear = difference(polygon, union(footprints)).sort((a, b) => area([b]) - area([a]))[0] ?? {
    outer: [],
    holes: [],
  }
  clearPolygonCache.set(key, clear)
  if (clearPolygonCache.size > GEOMETRY_CACHE_LIMIT) {
    clearPolygonCache.delete(clearPolygonCache.keys().next().value!)
  }
  return clear
}

/** Parts of a room's ceiling smaller than this (m²) are wall-junction slivers, not ceiling. */
const MIN_CEILING_PART_AREA = 0.01

/**
 * A room's ceiling outline: its face minus the plane-bound boundary walls, which
 * rise to the storey plane above it. An explicit-height wall (half wall, parapet,
 * a wall standing on a raised floor) may stop below the ceiling or start above it,
 * so the ceiling spans it to the reference line, as legacy ceilings did, instead of
 * leaving a slot; where such a wall does reach, it hides that strip. A legacy
 * ceiling stored above the storey plane meets no wall and keeps its whole face.
 * Every part is kept (walls can pinch a room in two); a room whose walls leave
 * nothing, or whose boolean fails on acute miters, keeps its reference face rather
 * than losing its ceiling. Largest part first.
 */
function ceilingSurface(
  face: { polygon: Polygon; boundaryWallIds: readonly string[] },
  aboveStorey: boolean,
  nodes: SceneNodes,
  wallFootprints: ReadonlyMap<string, Ring>,
): Polygon[] {
  const reaching: Ring[] = []
  if (!aboveStorey) {
    for (const id of face.boundaryWallIds) {
      const wall = nodes[id]
      if (wall?.type === 'wall' && wall.height == null && wallFootprints.has(id)) {
        reaching.push(wallFootprints.get(id)!)
      }
    }
  }
  if (!reaching.length) return [face.polygon]
  let key = polygonKey(face.polygon)
  for (const fp of reaching) key += `#${ringKey(fp)}`
  const hit = ceilingSurfaceCache.get(key)
  if (hit) {
    ceilingSurfaceCache.delete(key)
    ceilingSurfaceCache.set(key, hit)
    return hit
  }
  const parts = difference(face.polygon, union(reaching))
    .filter((part) => area([part]) >= MIN_CEILING_PART_AREA)
    .sort((a, b) => area([b]) - area([a]))
  const result = parts.length ? parts : [face.polygon]
  ceilingSurfaceCache.set(key, result)
  if (ceilingSurfaceCache.size > GEOMETRY_CACHE_LIMIT) {
    ceilingSurfaceCache.delete(ceilingSurfaceCache.keys().next().value!)
  }
  return result
}

const frozenZoneFaceIouCache = new WeakMap<ZoneNode, Map<string, number>>()

function cachedZoneFaceIou(
  zone: ZoneNode,
  zonePoly: Polygon,
  face: { key: string; polygon: Polygon; box: BBox; area: number; exactKey?: string },
  zoneBox: BBox,
  zoneArea: number,
  immutable: boolean,
): number {
  if (!boxesOverlap(zoneBox, face.box)) return 0
  if (polygonsEqual(zonePoly, face.polygon)) return zoneArea > 0 ? 1 : 0
  if (immutable && Object.isFrozen(zone) && isFrozenPolygonGeometry(zone.polygon, zone.holes)) {
    // Key by exact face geometry (outer + holes), not face.key which rounds vertices to 1 mm.
    let faceCacheKey = face.exactKey
    if (faceCacheKey === undefined) {
      faceCacheKey = polygonKey(face.polygon)
      face.exactKey = faceCacheKey
    }
    let byFace = frozenZoneFaceIouCache.get(zone)
    const hit = byFace?.get(faceCacheKey)
    if (hit !== undefined) return hit
    const value = iou(zonePoly, face.polygon, zoneBox, face.box, zoneArea, face.area)
    if (!byFace) {
      byFace = new Map()
      frozenZoneFaceIouCache.set(zone, byFace)
    }
    if (byFace.size >= 64) byFace.clear()
    byFace.set(faceCacheKey, value)
    return value
  }
  return iou(zonePoly, face.polygon, zoneBox, face.box, zoneArea, face.area)
}

function iou(
  a: Polygon,
  b: Polygon,
  aBox: BBox = ringBox(a.outer),
  bBox: BBox = ringBox(b.outer),
  aArea?: number,
  bArea?: number,
) {
  if (!boxesOverlap(aBox, bBox)) return 0
  if (polygonsEqual(a, b)) return (aArea ?? area([a])) > 0 ? 1 : 0
  const overlap = area(intersection(a, b))
  if (overlap <= 0) return 0
  const combined = (aArea ?? area([a])) + (bArea ?? area([b])) - overlap
  return combined > 0 ? overlap / combined : 0
}

const ceilingClearOverlapCache = new WeakMap<CeilingNode, WeakMap<Polygon, number>>()

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') {
    return typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)
  }
  const aIsArr = Array.isArray(a)
  if (aIsArr !== Array.isArray(b)) return false
  if (aIsArr) {
    const arrA = a as unknown[]
    const arrB = b as unknown[]
    if (arrA.length !== arrB.length) return false
    for (let i = 0; i < arrA.length; i++) {
      const av = arrA[i]
      const bv = arrB[i]
      if (av === bv) continue
      if ((av === undefined && bv === null) || (av === null && bv === undefined)) continue
      if (!equal(av, bv)) return false
    }
    return true
  }
  if (a.constructor !== Object || b.constructor !== Object) {
    return JSON.stringify(a) === JSON.stringify(b)
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA)
  let countA = 0
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]!
    const av = recA[k]
    if (av === undefined) continue
    countA += 1
    const bv = recB[k]
    if (bv === undefined || !equal(av, bv)) return false
  }
  const keysB = Object.keys(recB)
  let countB = 0
  for (let i = 0; i < keysB.length; i++) {
    if (recB[keysB[i]!] !== undefined) countB += 1
  }
  return countA === countB
}

/** Span overlap below this (a fraction of the boundary) is a shared endpoint, not a shared edge. */
const SPAN_OVERLAP = 1e-6

/**
 * The rooms closed off outside the house, and what they are by default: open to the outside across
 * invisible walls or railings nothing stands behind, along at least as much of their edge as walls
 * close (a porch on the front, or in a corner of the house). Closed with invisible walls, a porch;
 * fenced with railings alone, a deck. A room walled on three sides and open on the fourth (a
 * kitchen open to a terrace, a recessed porch) is not one of them. `lengthOf` is a wall's or a
 * separator's length; `railingIds` the railing walls.
 */
export function outsideRoomTypes(
  rooms: readonly { spans: readonly BoundarySpan[] }[],
  lengthOf: (boundaryId: string) => number,
  railingIds: ReadonlySet<string> = new Set(),
): Map<string, 'porch' | 'deck'> {
  const railing = (span: BoundarySpan) => span.kind === 'wall' && railingIds.has(span.boundaryId)
  const { exposed } = openLineExposure(rooms, (span) => span.kind === 'separator' || railing(span))
  const spanLength = (span: BoundarySpan) => (span.t1 - span.t0) * lengthOf(span.boundaryId)
  const types = new Map<string, 'porch' | 'deck'>()
  for (const room of rooms) {
    let open = 0
    let walled = 0
    let invisible = false
    for (const span of room.spans) {
      if (span.kind === 'wall' && !railing(span)) walled += spanLength(span)
      else if (exposed(span)) {
        open += spanLength(span)
        invisible ||= span.kind === 'separator'
      }
    }
    if (room.spans[0] && open > 0 && open >= walled - 1e-6)
      types.set(room.spans[0].roomId, invisible ? 'porch' : 'deck')
  }
  return types
}

/** Each separator span's spans across it, and whether any stretch of it has none. */
function separatorExposure(rooms: readonly { spans: readonly BoundarySpan[] }[]) {
  return openLineExposure(rooms, (span) => span.kind === 'separator')
}

/** Each open line's span (`isOpen`): the spans across it, and whether any stretch of it has none. */
function openLineExposure(
  rooms: readonly { spans: readonly BoundarySpan[] }[],
  isOpen: (span: BoundarySpan) => boolean,
) {
  const separatorSpans = rooms.flatMap((room) => room.spans.filter(isOpen))
  const across = (span: BoundarySpan) =>
    separatorSpans
      .filter(
        (other) =>
          other.boundaryId === span.boundaryId &&
          other.face !== span.face &&
          Math.min(span.t1, other.t1) - Math.max(span.t0, other.t0) > SPAN_OVERLAP,
      )
      .sort((a, b) => a.t0 - b.t0)
  const exposed = (span: BoundarySpan) => {
    let reach = span.t0
    for (const other of across(span)) {
      if (other.t0 > reach + SPAN_OVERLAP) return true
      reach = Math.max(reach, other.t1)
    }
    return reach < span.t1 - SPAN_OVERLAP
  }
  return { across, exposed }
}

/**
 * The rooms that are outside: a porch, deck or patio (`roomType`, outdoors whatever covers it), and
 * a room without a ceiling left without crossing a wall, through a separator no room stands behind
 * or into another such room. A porch made a room for its floor left its wall with no outside: the
 * front door faced the hall. A room that only lost its ceiling is walled in and a kitchen open to a
 * terrace keeps its ceiling, so both stay inside; so does a courtyard walled on every side, a limit
 * of this rule.
 */
export function outdoorRoomIds(
  rooms: readonly { spans: readonly BoundarySpan[]; hasCeiling: boolean; outdoor?: boolean }[],
): Set<string> {
  const { across, exposed } = separatorExposure(rooms)
  const open = new Map(
    rooms.flatMap((room) =>
      (!room.hasCeiling || room.outdoor) && room.spans[0]
        ? [[room.spans[0].roomId, room.spans] as const]
        : [],
    ),
  )
  const declared = new Set(
    rooms.flatMap((room) => (room.outdoor && room.spans[0] ? [room.spans[0].roomId] : [])),
  )
  const queue = [...open].flatMap(([id, spans]) =>
    declared.has(id) || spans.some((span) => span.kind === 'separator' && exposed(span))
      ? [id]
      : [],
  )
  const outdoor = new Set(queue)
  for (let id = queue.pop(); id !== undefined; id = queue.pop())
    for (const span of open.get(id)!)
      if (span.kind === 'separator')
        for (const other of across(span))
          if (open.has(other.roomId) && !outdoor.has(other.roomId)) {
            outdoor.add(other.roomId)
            queue.push(other.roomId)
          }
  return outdoor
}

/** A wall face is inside when an indoor room stands on it; an outdoor room's face is outside. */
export function classifyWallSides(
  wall: WallNode,
  spans: readonly BoundarySpan[],
  outdoor: ReadonlySet<string> = new Set(),
): Pick<WallNode, 'frontSide' | 'backSide'> {
  if (wall.metadata?.roomBoundary === false) return { frontSide: 'unknown', backSide: 'unknown' }
  const boundary = spans.filter((span) => span.boundaryId === wall.id)
  if (!boundary.length) return { frontSide: wall.frontSide, backSide: wall.backSide }
  const indoor = (face: BoundarySpan['face']) =>
    boundary.some((span) => span.face === face && !outdoor.has(span.roomId))
  return {
    frontSide: indoor('a') ? 'interior' : 'exterior',
    backSide: indoor('b') ? 'interior' : 'exterior',
  }
}

function classifyWallSidesFromBoundarySpans(
  wall: WallNode,
  boundary: readonly BoundarySpan[] | undefined,
  outdoor: ReadonlySet<string>,
): Pick<WallNode, 'frontSide' | 'backSide'> {
  if (wall.metadata?.roomBoundary === false) return { frontSide: 'unknown', backSide: 'unknown' }
  if (!boundary?.length) return { frontSide: wall.frontSide, backSide: wall.backSide }
  let frontIndoor = false
  let backIndoor = false
  for (const span of boundary) {
    if (outdoor.has(span.roomId)) continue
    if (span.face === 'a') frontIndoor = true
    else backIndoor = true
    if (frontIndoor && backIndoor) break
  }
  return {
    frontSide: frontIndoor ? 'interior' : 'exterior',
    backSide: backIndoor ? 'interior' : 'exterior',
  }
}

function collectRetainedCommitRooms({
  levelId,
  level,
  nodes,
  previousNodes,
  walls,
  zones,
  allCeilings,
  ceilings,
  extracted,
  wallFootprints,
  examinedWallIds,
  ceilingOpenings,
  ceilingOpeningBoxes,
  commitRooms,
}: {
  levelId: string
  level: Extract<AnyNode, { type: 'level' }>
  nodes: SceneNodes
  previousNodes: SceneNodes
  walls: readonly WallNode[]
  zones: readonly ZoneNode[]
  allCeilings: readonly CeilingNode[]
  ceilings: readonly CeilingNode[]
  extracted: readonly ExtractedRoom[]
  wallFootprints: ReadonlyMap<string, Ring>
  examinedWallIds?: ReadonlySet<string>
  ceilingOpenings: ReadonlyArray<{ id: string }>
  ceilingOpeningBoxes: ReadonlyMap<string, BBox>
  commitRooms?: FloorPlatePreviewCache['commitRooms']
}): Map<string, StructureRoom> {
  const retained = new Map<string, StructureRoom>()
  if (extracted.length === 0 || zones.length === 0) return retained

  // Determine whether we can prove every boundary wall of a room kept its exact mitered footprint.
  let allWallsUnchanged = false
  if (!examinedWallIds) {
    const prevWalls = levelBoundaries(previousNodes, levelId).filter(
      (node): node is WallNode => node.type === 'wall',
    )
    allWallsUnchanged =
      prevWalls.length === walls.length && walls.every((wall) => previousNodes[wall.id] === wall)
    if (!allWallsUnchanged) return retained
  }

  // A topology fallback examines the whole connected component. Its unchanged walls
  // need not invalidate every room: compare their actual mitered footprints instead.
  let previousFootprints: Map<string, Ring> | undefined
  const footprintUnchanged = (wallId: string) => {
    if (!previousFootprints) {
      const previousWalls = levelBoundaries(previousNodes, levelId)
        .filter((node): node is WallNode => node.type === 'wall')
        .sort((a, b) => compareIds(a.id, b.id))
      const previousMiters = calculateLevelMiters(previousWalls)
      previousFootprints = new Map(
        previousWalls.map((wall) => [
          wall.id,
          getWallPlanFootprint(wall, previousMiters).map(({ x, y }): [number, number] => [x, y]),
        ]),
      )
    }
    const before = previousFootprints.get(wallId)
    const after = wallFootprints.get(wallId)
    return !!before && !!after && ringsEqual(before, after)
  }

  const prevLevel = previousNodes[levelId]
  const levelHeightChanged = prevLevel?.type === 'level' && prevLevel.height !== level.height

  const zoneBoxes = zones.map((zone) => ringBox(zone.polygon))
  const zoneIndexById = new Map<string, number>()
  const zonesByOuterKey = new Map<string, number[]>()
  for (let i = 0; i < zones.length; i += 1) {
    const zone = zones[i]!
    zoneIndexById.set(zone.id, i)
    if (!zone.autoFromWalls || zone.spaceRole !== 'room' || zone.enclosureStatus !== 'enclosed')
      continue
    const key = ringKey(zone.polygon)
    const list = zonesByOuterKey.get(key)
    if (list) list.push(i)
    else zonesByOuterKey.set(key, [i])
  }

  const autoCeilingsByZoneId = new Map<string, CeilingNode[]>()
  const hazardCeilingBoxes: BBox[] = []
  for (const ceiling of allCeilings) {
    if (ceiling.boundary !== 'auto') {
      hazardCeilingBoxes.push(ringBox(ceiling.polygon))
      continue
    }
    if (ceiling.zoneId && zoneIndexById.has(ceiling.zoneId)) {
      const list = autoCeilingsByZoneId.get(ceiling.zoneId)
      if (list) list.push(ceiling)
      else autoCeilingsByZoneId.set(ceiling.zoneId, [ceiling])
    } else {
      hazardCeilingBoxes.push(ringBox(ceiling.polygon))
    }
  }

  const storedHeight = getStoredLevelHeight(level)
  const immutableNodes = hasImmutableNodeBase(nodes)

  for (const face of extracted) {
    if (face.spans.some((span) => span.kind !== 'wall')) continue
    const boundaryWallIds = [
      ...new Set(face.spans.map((span) => span.boundaryId as WallNode['id'])),
    ].sort()
    let wallsUntouched = true
    for (let i = 0; i < boundaryWallIds.length; i += 1) {
      const wId = boundaryWallIds[i]!
      if (
        previousNodes[wId] !== nodes[wId] ||
        (examinedWallIds?.has(wId) && !footprintUnchanged(wId))
      ) {
        wallsUntouched = false
        break
      }
    }
    if (!wallsUntouched) continue

    const facePolygon: Polygon = { outer: face.referencePolygon, holes: face.holes }
    const candidates = zonesByOuterKey.get(ringKey(face.referencePolygon))
    if (!candidates || candidates.length !== 1) continue
    const zIdx = candidates[0]!
    const zone = zones[zIdx]!
    if (
      previousNodes[zone.id] !== nodes[zone.id] ||
      !holesEqual(zone.holes ?? [], face.holes) ||
      !sameStringArray(zone.boundaryWallIds, boundaryWallIds) ||
      (zone.boundarySeparatorIds?.length ?? 0) > 0 ||
      !(zone.seed && containsPoint([facePolygon], zone.seed))
    ) {
      continue
    }

    const faceBox = zoneBoxes[zIdx]!
    const overlapFace = {
      key: face.id,
      polygon: facePolygon,
      box: faceBox,
      area: area([facePolygon]),
    }
    let overlapsOtherZone = false
    for (let i = 0; i < zones.length; i += 1) {
      if (i === zIdx || !boxesOverlap(zoneBoxes[i]!, faceBox)) continue
      const other = zones[i]!
      const otherPolygon = footprint(other)
      if (
        cachedZoneFaceIou(
          other,
          otherPolygon,
          overlapFace,
          zoneBoxes[i]!,
          area([otherPolygon]),
          immutableNodes,
        ) > 0
      ) {
        overlapsOtherZone = true
        break
      }
    }
    if (overlapsOtherZone) continue

    let overlapsOpening = false
    for (let i = 0; i < ceilingOpenings.length; i += 1) {
      if (boxesOverlap(ceilingOpeningBoxes.get(ceilingOpenings[i]!.id)!, faceBox)) {
        overlapsOpening = true
        break
      }
    }
    if (zone.hasCeiling !== false && overlapsOpening) continue

    let overlapsHazardCeiling = false
    for (let i = 0; i < hazardCeilingBoxes.length; i += 1) {
      if (boxesOverlap(hazardCeilingBoxes[i]!, faceBox)) {
        overlapsHazardCeiling = true
        break
      }
    }
    if (zone.hasCeiling !== false && overlapsHazardCeiling) continue

    const linkedCeilings = autoCeilingsByZoneId.get(zone.id) ?? []
    const cachedEntry = commitRooms?.get(face.id)

    if (zone.hasCeiling === false) {
      if (linkedCeilings.length !== 0) continue
    } else {
      if (linkedCeilings.length !== 1) continue
      const ceiling = linkedCeilings[0]!
      if (
        previousNodes[ceiling.id] !== nodes[ceiling.id] ||
        (ceiling.openingIds?.length ?? 0) > 0 ||
        (ceiling.holes.length > 0 &&
          !ceiling.holes.every((_, i) => ceiling.holeMetadata[i]?.source === 'room')) ||
        (levelHeightChanged && ceiling.height !== undefined) ||
        !ceiling.children.every((childId) => previousNodes[childId] === nodes[childId])
      ) {
        continue
      }
      if (
        !(
          cachedEntry &&
          cachedEntry.zoneId === zone.id &&
          cachedEntry.ceilingId === ceiling.id &&
          cachedEntry.ceilingRef === ceiling &&
          ringsEqual(cachedEntry.facePolygon, face.referencePolygon) &&
          holesEqual(cachedEntry.faceHoles, face.holes)
        )
      ) {
        const surface = ceilingSurface(
          { polygon: facePolygon, boundaryWallIds },
          ceiling.height !== undefined && ceiling.height > storedHeight + 1e-6,
          nodes,
          wallFootprints,
        )
        if (surface.length !== 1 || !polygonsEqual(footprint(ceiling), surface[0]!)) continue
        commitRooms?.set(face.id, {
          zoneId: zone.id,
          ceilingId: ceiling.id,
          ceilingRef: ceiling,
          facePolygon: face.referencePolygon,
          faceHoles: face.holes,
        })
      }
    }

    retained.set(zone.id, {
      zoneId: zone.id,
      polygon: zone.polygon,
      holes: zone.holes ?? [],
      clear: cachedClearPolygon(facePolygon, boundaryWallIds, wallFootprints),
      spans: face.spans,
    })
  }
  return retained
}

export function reconcileLevelStructure(
  input: Parameters<typeof planLevelStructure>[0],
): ReturnType<typeof planLevelStructure> {
  try {
    const absorbed = absorbWallSeparators(input.nodes, input.levelId, () =>
      input.mintId('separator'),
    )
    const result = planLevelStructure({
      ...input,
      nodes: absorbed.nodes,
      extractedRooms: absorbed.patches.length ? undefined : input.extractedRooms,
      examinedWallIds: absorbed.patches.length ? undefined : input.examinedWallIds,
    })
    return { ...result, patches: [...absorbed.patches, ...result.patches] }
  } catch (error) {
    warnPlateFailure(
      input.levelId,
      queryNodes(input.nodes, { parentId: input.levelId }).map((node) => node.id),
      error,
    )
    return {
      patches: [],
      snapshot: { levelId: input.levelId, rooms: [] },
      events: [],
      metrics: { levelId: input.levelId, totalRooms: 0, retainedRooms: 0, recomputedRooms: 0 },
    }
  }
}

function planLevelStructure({
  levelId,
  nodes,
  previousNodes,
  mintId,
  openingIndex,
  previewBaseline,
  extractedRooms,
  examinedWallIds,
  floorPreviewCache,
}: {
  levelId: string
  nodes: SceneNodes
  previousNodes?: SceneNodes
  mintId: (kind: 'zone' | 'ceiling' | 'slab' | 'separator' | 'column' | 'beam') => string
  openingIndex?: FloorOpeningIndex
  previewBaseline?: StructurePreviewBaseline
  extractedRooms?: ExtractedRoom[]
  examinedWallIds?: ReadonlySet<string>
  floorPreviewCache?: FloorPlatePreviewCache
}): {
  patches: NodePatch[]
  snapshot: LevelStructureSnapshot
  events: StructureEvent[]
  metrics: LevelStructureMetrics
} {
  const snapshot: LevelStructureSnapshot = { levelId, rooms: [] }
  const events: StructureEvent[] = []
  const level = nodes[levelId]
  if (level?.type !== 'level') {
    return {
      patches: [],
      snapshot,
      events,
      metrics: { levelId, totalRooms: 0, retainedRooms: 0, recomputedRooms: 0 },
    }
  }
  const building = level.parentId ? nodes[level.parentId] : undefined
  const units =
    building?.type === 'building'
      ? building.children.flatMap((id) => (nodes[id]?.type === 'unit' ? [nodes[id]!] : []))
      : []
  const children = levelBoundaries(nodes, levelId).sort((a, b) => compareIds(a.id, b.id))
  const walls = children.filter((node): node is WallNode => node.type === 'wall')
  const separators = children.filter((node): node is SeparatorNode => node.type === 'separator')
  const allZones = children.filter((node): node is ZoneNode => node.type === 'zone')
  const stacked = allZones.filter(
    (zone) => zone.spaceRole === 'room' && zone.floor?.support === 'open',
  )
  const zones = allZones.filter((zone) => !stacked.includes(zone))
  const allCeilings = children.filter((node): node is CeilingNode => node.type === 'ceiling')
  const ceilings = allCeilings.filter((node) => node.boundary === 'auto')
  const miters = getCachedLevelMiters(levelId, walls)
  const wallFootprints = new Map(
    walls.map((wall) => [
      wall.id,
      getWallPlanFootprint(wall, miters).map(({ x, y }): [number, number] => [x, y]),
    ]),
  )
  const extracted =
    extractedRooms && separators.length === 0
      ? extractedRooms
      : floorRoomFaces([...walls, ...separators])
  const ceilingOpenings = openingsForSurface(nodes, levelId, 'ceiling', openingIndex)
  const ceilingOpeningBoxes = new Map(
    ceilingOpenings.map((opening) => [opening.id, ringBox(opening.polygon)]),
  )
  // Merges, splits, islands and mezzanines still use the full identity/partition rules.
  let retained = new Map<string, StructureRoom>()
  if (previewBaseline && previewBaseline.topology === topologyKey(extracted)) {
    for (const face of extracted) {
      const cached = previewBaseline.rooms.get(face.id)
      if (
        cached &&
        equal(cached.room.polygon, face.referencePolygon) &&
        equal(cached.room.holes, face.holes) &&
        equal(cached.room.spans, face.spans) &&
        cached.walls === roomWallsKey(face, nodes, wallFootprints)
      )
        retained.set(cached.room.zoneId, cached.room)
    }
  } else if (!previewBaseline && previousNodes && stacked.length === 0 && separators.length === 0) {
    if (floorPreviewCache) floorPreviewCache.commitRooms ??= new Map()
    const commitRooms = floorPreviewCache?.commitRooms
    retained = collectRetainedCommitRooms({
      levelId,
      level,
      nodes,
      previousNodes,
      walls,
      zones,
      allCeilings,
      ceilings,
      extracted,
      wallFootprints,
      examinedWallIds,
      ceilingOpenings,
      ceilingOpeningBoxes,
      commitRooms,
    })
  }
  const retainedByFace = new Map(
    [...retained.values()].map((room) => [room.spans[0]?.roomId, room]),
  )
  const faces = [...extracted]
    .sort((a, b) => compareIds(a.id, b.id))
    .map((room) => {
      const polygon = { outer: room.referencePolygon, holes: room.holes }
      const kept = retainedByFace.get(room.id)
      const boundaryWallIds = [
        ...new Set(
          room.spans
            .filter((span) => span.kind === 'wall')
            .map((span) => span.boundaryId as WallNode['id']),
        ),
      ].sort()
      const clear = kept?.clear ?? cachedClearPolygon(polygon, boundaryWallIds, wallFootprints)
      return {
        key: room.id,
        polygon,
        box: ringBox(polygon.outer),
        area: kept ? 0 : area([polygon]),
        clear,
        clearBox: kept ? ([0, 0, 0, 0] as BBox) : ringBox(clear.outer),
        clearArea: kept ? 0 : clear.outer.length >= 3 ? area([clear]) : 0,
        spans: room.spans,
        boundaryWallIds,
        boundarySeparatorIds: [
          ...new Set(
            room.spans.filter((span) => span.kind === 'separator').map((span) => span.boundaryId),
          ),
        ].sort(),
      }
    })
  const faceIndexByKey = new Map(faces.map((face, index) => [face.key, index]))
  const next = new Map<string, AnyNode>()
  const deleted = new Set<AnyNodeId>()
  for (const child of children)
    if (
      child.type === 'floor-opening' &&
      child.source === 'stair' &&
      child.ownerId &&
      nodes[child.ownerId]?.type !== 'stair'
    )
      deleted.add(child.id)
  const put = (node: AnyNode) => next.set(node.id, node)
  const preferred = new Map<string, number>()
  const adoptionFits = new Map<string, ZoneFaceFit>()
  const scores = new Map<string, number[]>()
  const immutableNodesForIou = hasImmutableNodeBase(nodes)
  for (const zone of zones) {
    const kept = retained.get(zone.id)
    if (kept) {
      const keptIndex = faceIndexByKey.get(kept.spans[0]?.roomId ?? '')
      if (keptIndex !== undefined) preferred.set(zone.id, keptIndex)
      continue
    }
    const zonePoly = footprint(zone)
    const zoneBox = ringBox(zonePoly.outer)
    const zoneArea = area([zonePoly])
    const overlaps = faces.map((face) => {
      if (retainedByFace.has(face.key)) return 0
      return cachedZoneFaceIou(zone, zonePoly, face, zoneBox, zoneArea, immutableNodesForIou)
    })
    scores.set(zone.id, overlaps)
    if (!(zone.autoFromWalls && zone.spaceRole === 'room')) {
      // Hand-drawn zones follow the load migration's adoption rule.
      const fit = adoptableFace(zoneFaceFits(zone, faces, overlaps))
      if (fit) {
        preferred.set(zone.id, fit.face)
        adoptionFits.set(zone.id, fit)
      }
      continue
    }
    const face = existingRoomFace(zone, faces, overlaps)
    if (face !== undefined) preferred.set(zone.id, face)
  }
  const sourceByFace = new Map<number, ZoneNode>()
  const zoneByFace = new Map<number, ZoneNode>()
  const retiredTo = new Map<string, string>()
  const nextRoomName = roomNameAllocator(allZones)
  // A new room closed off outside the house is a porch, or a deck when railings fence it
  // (`lib/outdoor-room`).
  let outsideTypesCache: Map<string, 'porch' | 'deck'> | undefined
  const getOutsideTypes = () => {
    if (!outsideTypesCache) {
      const boundaryLengths = new Map(
        [...walls, ...separators].map((boundary) => [
          boundary.id as string,
          Math.hypot(boundary.end[0] - boundary.start[0], boundary.end[1] - boundary.start[1]),
        ]),
      )
      outsideTypesCache = outsideRoomTypes(
        faces,
        (id) => boundaryLengths.get(id) ?? 0,
        railingWallIds(walls),
      )
    }
    return outsideTypesCache
  }
  const roomNames = allZones.map((zone) => zone.name)
  faces.forEach((face, index) => {
    const kept = retainedByFace.get(face.key)
    if (kept) {
      const zone = nodes[kept.zoneId] as ZoneNode
      zoneByFace.set(index, zone)
      sourceByFace.set(index, zone)
      snapshot.rooms.push(kept)
      return
    }
    const rooms = zones
      .filter((zone) => preferred.get(zone.id) === index && !adoptionFits.has(zone.id))
      .sort(compareExistingRooms(face))
    // An existing room keeps its face; a hand-drawn zone that loses stays as it is.
    const drawn = zones
      .filter((zone) => preferred.get(zone.id) === index && adoptionFits.has(zone.id))
      .map((zone) => ({ id: zone.id, zone, fit: adoptionFits.get(zone.id)! }))
      .sort(compareAdoptionFits)
    const survivor = rooms[0] ?? drawn[0]?.zone
    const contenders = rooms
    const source =
      survivor ??
      zones
        .filter(
          (zone) =>
            zone.autoFromWalls &&
            zone.spaceRole === 'room' &&
            (scores.get(zone.id)?.[index] ?? 0) > 0,
        )
        .sort(
          (a, b) => scores.get(b.id)![index]! - scores.get(a.id)![index]! || compareIds(a.id, b.id),
        )[0]
    if (source) sourceByFace.set(index, source)
    const outside =
      !survivor && !source && face.spans[0]
        ? getOutsideTypes().get(face.spans[0].roomId)
        : undefined
    const zone =
      survivor ??
      (outside
        ? newZone({
            id: mintId('zone'),
            parentId: levelId,
            name: nextOutdoorRoomName(outside, roomNames),
            polygon: face.polygon.outer,
            roomType: outside,
            floor: {
              drop: OUTDOOR_ROOM_DEFAULTS[outside].drop,
              finish: OUTDOOR_ROOM_DEFAULTS[outside].finish,
            },
            ...(OUTDOOR_ROOM_DEFAULTS[outside].covered ? {} : { hasCeiling: false }),
          })
        : newZone({
            id: mintId('zone'),
            parentId: levelId,
            name: nextRoomName(),
            polygon: face.polygon.outer,
            floor: source?.floor,
            wallMaterial: source?.wallMaterial,
            floorStepFinish: source?.floorStepFinish,
            floorStepOverrides: source?.floorStepOverrides,
            floorEdgeFinish: source?.floorEdgeFinish,
            hasFloor: source?.hasFloor,
            hasCeiling: source?.hasCeiling,
            roomType: source?.roomType,
          }))
    if (outside) roomNames.push(zone.name)
    const seed =
      zone.seed && containsPoint([face.polygon], zone.seed)
        ? zone.seed
        : polygonInteriorPoint(
            { polygon: face.polygon.outer, holes: face.polygon.holes },
            !zone.seed,
          )
    const updated: ZoneNode = {
      ...zone,
      spaceRole: 'room',
      autoFromWalls: true,
      enclosureStatus: 'enclosed',
      seed,
      polygon: face.polygon.outer,
      holes: face.polygon.holes,
      boundaryWallIds: face.boundaryWallIds,
      boundarySeparatorIds: face.boundarySeparatorIds,
    }
    put(updated)
    zoneByFace.set(index, updated)
    snapshot.rooms.push({
      zoneId: updated.id,
      polygon: updated.polygon,
      holes: updated.holes,
      clear: face.clear,
      spans: face.spans,
    })
    if (!survivor) events.push({ type: 'created', zoneId: zone.id })
    else if (!survivor.autoFromWalls || survivor.spaceRole !== 'room')
      events.push({ type: 'adopted', zoneId: zone.id })
    else if (survivor.enclosureStatus === 'open') events.push({ type: 'reopened', zoneId: zone.id })
    for (const retired of contenders.slice(1)) {
      deleted.add(retired.id)
      retiredTo.set(retired.id, zone.id)
      events.push({ type: 'retired', zoneId: retired.id, survivorId: zone.id })
    }
  })
  for (const zone of zones) {
    if (preferred.has(zone.id) || !zone.autoFromWalls || zone.spaceRole !== 'room') continue
    put({ ...zone, enclosureStatus: 'open' })
    if (zone.enclosureStatus !== 'open') events.push({ type: 'opened', zoneId: zone.id })
  }
  // Partition spatial intent with the same faces used for identity, including holes.
  for (const [index, zone] of zoneByFace) {
    if (retained.has(zone.id)) continue
    const source = sourceByFace.get(index)
    if (!source) continue
    const face = faces[index]!
    const contributors = zones.filter(
      (candidate) => candidate.id === source.id || retiredTo.get(candidate.id) === zone.id,
    )
    // Painted floor and ceiling parts follow the room: kept whole when it is
    // unchanged, else each contributor's regions clipped to the new face.
    const partition = (pick: (zone: ZoneNode) => SurfacePaintRegion[] | undefined) =>
      contributors.length === 1 && equal(footprint(source), face.polygon)
        ? pick(source)
        : contributors
            .flatMap((candidate) => pick(candidate) ?? [])
            .flatMap((region) =>
              intersection(region.polygon, face.polygon).map((part) => ({
                ...region,
                polygon: part.outer,
              })),
            )
    const regions = partition((candidate) => candidate.floor?.regions)
    const ceilingRegions = partition((candidate) => candidate.ceiling?.regions)
    const overrides = contributors
      .flatMap((candidate) => candidate.wallOverrides ?? [])
      .filter((override) =>
        face.spans.some(
          (span) => span.boundaryId === override.wallId && span.face === override.face,
        ),
      )
    if (contributors.some((candidate) => candidate.floor?.regions))
      zone.floor = { ...zone.floor, regions }
    if (contributors.some((candidate) => candidate.ceiling?.regions))
      zone.ceiling = { ...zone.ceiling, regions: ceilingRegions }
    if (contributors.some((candidate) => candidate.wallOverrides))
      zone.wallOverrides = [
        ...new Map(
          overrides.map((override) => [`${override.wallId}:${override.face}`, override]),
        ).values(),
      ]
    // Doorway step paint follows its doors into the merged room; the room's own
    // paint wins a doorway both stored.
    if (
      contributors.some((candidate) => candidate.id !== zone.id && candidate.floorStepOverrides)
    ) {
      const steps = new Map<string, FloorStepOverride>()
      for (const candidate of [zone, ...contributors])
        for (const entry of candidate.floorStepOverrides ?? []) {
          const id = `${entry.key}#${entry.step ?? ''}`
          if (!steps.has(id)) steps.set(id, entry)
        }
      zone.floorStepOverrides = [...steps.values()]
    }
  }
  // A step keyed by a room that merged into another now looks at the survivor.
  if (retiredTo.size)
    for (const candidate of allZones) {
      if (deleted.has(candidate.id)) continue
      const current = (next.get(candidate.id) ?? candidate) as ZoneNode
      const remapped = remapFloorStepOverrideKeys(current, retiredTo)
      if (remapped) put(remapped)
    }
  for (const zone of stacked) {
    const clear = difference(footprint(zone), union([...wallFootprints.values()])).sort(
      (a, b) => area([b]) - area([a]),
    )[0]
    if (!clear) continue
    const stackedPoly = footprint(zone)
    const index = faces.length
    faces.push({
      key: `mezzanine:${zone.id}`,
      polygon: stackedPoly,
      box: ringBox(stackedPoly.outer),
      area: area([stackedPoly]),
      clear,
      clearBox: ringBox(clear.outer),
      clearArea: clear.outer.length >= 3 ? area([clear]) : 0,
      spans: [],
      boundaryWallIds: [],
      boundarySeparatorIds: [],
    })
    zoneByFace.set(index, zone)
    sourceByFace.set(index, zone)
    put(zone)
    snapshot.rooms.push({
      zoneId: zone.id,
      polygon: clear.outer,
      holes: clear.holes,
      clear,
      spans: [],
    })
  }
  const context = {
    revision: 0,
    walls: new Map(walls.map((wall) => [wall.id, wall])),
    wallFootprints,
    miters,
  }
  const immutableNodes = hasImmutableNodeBase(nodes)
  const floorPlan = buildFloorPlates({
    levelId,
    rooms: snapshot.rooms.map((room) => ({
      ...room,
      id: room.zoneId,
      context,
      zone: (next.get(room.zoneId) ?? nodes[room.zoneId]) as ZoneNode,
    })),
    slabs:
      previewBaseline?.slabs ??
      children
        .filter((node): node is SlabNode => node.type === 'slab')
        .map((slab) => parseSlabCached(slab, immutableNodes)),
    previewCache: previewBaseline?.floors ?? floorPreviewCache,
    mintId: (ids, component, role) => floorPlateId(levelId, role ?? 'base', ids, component),
    retiredZones: retiredTo,
    nodes,
    openingIndex,
  })
  for (const [index, room] of zoneByFace) {
    if (!room.floor?.footprint || room.floor.elevation === undefined) continue
    const base = floorPlan.plates.find(
      (plate) => plate.plateRole === 'base' && plate.zoneIds?.includes(room.id),
    )
    if (!base || Math.abs(base.elevation - room.floor.elevation) > 1e-6) continue
    const { elevation: _elevation, ...floor } = room.floor
    const updated = { ...room, floor }
    zoneByFace.set(index, updated)
    put(updated)
  }
  for (const plate of floorPlan.plates) put(plate)
  for (const plate of floorPlan.retired) deleted.add(plate.id)
  if (floorPlan.remap.size > 0)
    for (const node of queryNodes(nodes, {})) {
      if (deleted.has(node.id)) continue
      const updated = { ...(next.get(node.id) ?? node) } as AnyNode & {
        supportSlabId?: string
        deckSlabId?: string
      }
      let changed = false
      for (const field of ['supportSlabId', 'deckSlabId'] as const) {
        const host = updated[field]
        if (!(host && floorPlan.remap.has(host))) continue
        const replacement = replacementPlateFor(
          updated,
          field,
          [
            ...floorPlan.plates,
            ...children.filter(
              (node): node is SlabNode =>
                node.type === 'slab' && node.boundary !== 'auto' && !node.autoFromWalls,
            ),
          ],
          nodes,
        )
        if (replacement) updated[field] = replacement
        else delete updated[field]
        changed = true
      }
      if (changed) put(updated as AnyNode)
    }
  const ceilingByFace = new Map<number, CeilingNode>()
  const ceilingComponentsByFace = new Map<number, CeilingNode[]>()
  const usedCeilings = new Set<string>()
  const ceilingsByZoneId = new Map<string, CeilingNode[]>()
  for (const ceiling of ceilings) {
    if (!ceiling.zoneId) continue
    const list = ceilingsByZoneId.get(ceiling.zoneId)
    if (list) list.push(ceiling)
    else ceilingsByZoneId.set(ceiling.zoneId, [ceiling])
  }
  const ceilingBoxes = new Map<string, BBox>()
  const ceilingBox = (ceiling: CeilingNode): BBox => {
    let box = ceilingBoxes.get(ceiling.id)
    if (!box) {
      box = ringBox(ceiling.polygon)
      ceilingBoxes.set(ceiling.id, box)
    }
    return box
  }
  const immutableRecord = hasImmutableNodeBase(nodes)
  const allZoneIds = new Set(allZones.map((zone) => zone.id))
  for (const [index, zone] of zoneByFace) {
    if (retained.has(zone.id)) {
      for (const ceiling of ceilingsByZoneId.get(zone.id) ?? []) usedCeilings.add(ceiling.id)
      continue
    }
    if (
      zone.hasCeiling === false ||
      (zone.floor?.support === 'open' &&
        (zone.hasFloor === false ||
          resolvedFootprintPlane(nodes, zone, getStoredLevelHeight(level)) -
            (zone.floor.elevation ?? 0.05) <
            2))
    )
      continue
    const face = faces[index]!
    const clear = face.clear
    const clearBox = face.clearBox
    const clearArea = face.clearArea
    const coversFace = (ceiling: CeilingNode) => {
      if (!(clearArea > 0) || !boxesOverlap(ceilingBox(ceiling), clearBox)) return false
      if (
        immutableRecord &&
        Object.isFrozen(ceiling) &&
        isFrozenPolygonGeometry(ceiling.polygon, ceiling.holes)
      ) {
        let byClear = ceilingClearOverlapCache.get(ceiling)
        let overlap = byClear?.get(clear)
        if (overlap === undefined) {
          overlap = area(intersection(footprint(ceiling), clear))
          if (!byClear) {
            byClear = new WeakMap()
            ceilingClearOverlapCache.set(ceiling, byClear)
          }
          byClear.set(clear, overlap)
        }
        return overlap / clearArea >= ORPHAN_MERGE_COVERAGE_THRESHOLD
      }
      return (
        area(intersection(footprint(ceiling), clear)) / clearArea >= ORPHAN_MERGE_COVERAGE_THRESHOLD
      )
    }
    const source = sourceByFace.get(index)
    const linked =
      ceilings.find((ceiling) => ceiling.zoneId === zone.id && !usedCeilings.has(ceiling.id)) ??
      ceilings.find(
        (ceiling) =>
          retiredTo.get(ceiling.zoneId ?? '') === zone.id && !usedCeilings.has(ceiling.id),
      )
    if (
      !linked &&
      allCeilings.some((ceiling) => ceiling.boundary !== 'auto' && coversFace(ceiling))
    )
      continue
    const existing =
      linked ??
      ceilings.find(
        (ceiling) =>
          !(
            (ceiling.zoneId && allZoneIds.has(ceiling.zoneId as ZoneNode['id'])) ||
            usedCeilings.has(ceiling.id)
          ) && coversFace(ceiling),
      )
    const surface = ceilingSurface(
      faces[index]!,
      existing?.height !== undefined && existing.height > getStoredLevelHeight(level) + 1e-6,
      nodes,
      wallFootprints,
    )
    if (surface[0]!.outer.length < 3) continue
    const template = existing ?? ceilings.find((ceiling) => ceiling.zoneId === source?.id)
    const ceiling =
      existing ??
      CeilingNode.parse({
        id: mintId('ceiling'),
        parentId: levelId,
        name: `${zone.name || 'Room'} Ceiling`,
        polygon: [],
        material: template?.material,
        materialPreset: template?.materialPreset,
        slots: template?.slots,
        buildUp: template?.buildUp,
        visible: template?.visible,
      })
    const updated: CeilingNode = {
      ...ceiling,
      zoneId: zone.id,
      boundary: 'auto' as const,
      autoFromWalls: true,
      children: [] as CeilingNode['children'],
    }
    const cutouts =
      zone.floor?.support === 'open'
        ? []
        : union(
            stacked.flatMap((mezzanine) =>
              mezzanine.hasFloor === false ? [] : intersection(footprint(mezzanine), surface),
            ),
          )
    const base = surface.map((part) => ({
      outer: part.outer,
      holes: [
        ...part.holes,
        ...cutouts.flatMap((cutout) =>
          area(intersection(cutout, part)) > 1e-6 ? [cutout.outer] : [],
        ),
      ],
    }))
    const authored = ceilingOpenings
      .filter(
        (opening) =>
          !opening.legacyCeilingCuts &&
          boxesOverlap(ceilingOpeningBoxes.get(opening.id)!, face.box),
      )
      .flatMap((opening) =>
        intersection(opening.polygon, surface).map((part) => ({ opening, part })),
      )
    const parts = (
      authored.length ? difference(base, union(authored.map(({ part }) => part))) : base
    )
      .filter((part) => area([part]) > 1e-6)
      .sort((a, b) => area([b]) - area([a]))
    const components = parts.map((part, componentIndex) => {
      // Each part keeps the ceiling that already covers it, so a reload never swaps ids.
      const reused =
        [...new Set([ceiling, ...ceilings.filter((candidate) => candidate.zoneId === zone.id)])]
          .filter((candidate) => !usedCeilings.has(candidate.id))
          .map((candidate) => ({ candidate, overlap: iou(footprint(candidate), part) }))
          .filter(({ overlap }) => overlap > 0)
          .sort((a, b) => b.overlap - a.overlap || a.candidate.id.localeCompare(b.candidate.id))[0]
          ?.candidate ?? (componentIndex === 0 ? ceiling : undefined)
      const component: CeilingNode = {
        ...(reused ?? ceiling),
        ...updated,
        id: (reused?.id ?? mintId('ceiling')) as CeilingNode['id'],
        polygon: part.outer,
        holes: part.holes,
        holeMetadata: part.holes.map((hole) => {
          const match = authored.find(({ part: cut }) => area(intersection(hole, cut)) > 1e-6)
          return match
            ? { source: 'floor-opening' as const, openingId: match.opening.id }
            : { source: 'room' as const }
        }),
        ...(authored.length
          ? { openingIds: [...new Set(authored.map(({ opening }) => opening.id))].sort() }
          : { openingIds: undefined }),
        children: [],
      }
      for (const opening of ceilingOpenings) {
        for (const hole of opening.legacyCeilingCuts?.[component.id] ?? []) {
          if (component.holes.some((ring) => equal(ring, hole))) continue
          component.holes.push(hole)
          component.holeMetadata.push({ source: 'floor-opening', openingId: opening.id })
          component.openingIds = [...new Set([...(component.openingIds ?? []), opening.id])].sort()
        }
      }
      usedCeilings.add(component.id)
      put(component)
      return component
    })
    if (components.length) {
      ceilingByFace.set(index, components[0]!)
      ceilingComponentsByFace.set(index, components)
    }
  }
  const detected = faces.map((face) => ({
    poly: face.polygon.outer.map(pointFromTuple),
    holes: face.polygon.holes,
  }))
  const faceIndicesByZoneId = new Map<string, number[]>()
  const faceIndicesBySourceId = new Map<string, number[]>()
  const faceIndexByCeilingId = new Map<string, number>()
  const addIndex = (map: Map<string, number[]>, key: string | undefined, idx: number) => {
    if (!key) return
    const list = map.get(key)
    if (list) list.push(idx)
    else map.set(key, [idx])
  }
  for (const [index, ceiling] of ceilingByFace) {
    faceIndexByCeilingId.set(ceiling.id, index)
    addIndex(faceIndicesByZoneId, zoneByFace.get(index)?.id, index)
    addIndex(faceIndicesBySourceId, sourceByFace.get(index)?.id, index)
  }
  const ceilingFaceIndices = [...ceilingByFace.keys()]
  for (const ceiling of ceilings) {
    if (ceiling.zoneId && retained.has(ceiling.zoneId)) continue
    let related: number[]
    if (ceiling.zoneId) {
      const candidateSet = new Set<number>()
      const byOwn = faceIndexByCeilingId.get(ceiling.id)
      if (byOwn !== undefined) candidateSet.add(byOwn)
      for (const idx of faceIndicesByZoneId.get(ceiling.zoneId) ?? []) candidateSet.add(idx)
      for (const idx of faceIndicesBySourceId.get(ceiling.zoneId) ?? []) candidateSet.add(idx)
      const retiredTarget = retiredTo.get(ceiling.zoneId)
      if (retiredTarget) {
        for (const idx of faceIndicesByZoneId.get(retiredTarget) ?? []) candidateSet.add(idx)
      }
      related = [...candidateSet].sort((a, b) => a - b)
    } else {
      const cBox = ceilingBox(ceiling)
      related = ceilingFaceIndices.filter((index) => {
        const source = sourceByFace.get(index)
        return (
          ceilingByFace.get(index)?.id === ceiling.id ||
          ceiling.zoneId === zoneByFace.get(index)?.id ||
          ceiling.zoneId === source?.id ||
          (boxesOverlap(cBox, faces[index]!.box) &&
            area(intersection(footprint(ceiling), faces[index]!.polygon)) > 0)
        )
      })
    }
    const fallback =
      related.find((index) => ceilingByFace.get(index)?.id === ceiling.id) ?? related[0]
    const assignments = partitionCeilingChildren(ceiling, related, detected, fallback, (id) => {
      const node = nodes[id]
      return node && 'position' in node && Array.isArray(node.position)
        ? [node.position[0], node.position[2]]
        : undefined
    })
    for (const [index, childIds] of assignments) {
      const components = ceilingComponentsByFace.get(index) ?? [ceilingByFace.get(index)!]
      const target = ceilingByFace.get(index)!
      for (const id of childIds) {
        const child = nodes[id]
        if (!child || child.type === 'element-type') continue
        const position =
          'position' in child && Array.isArray(child.position)
            ? ([child.position[0], child.position[2]] as [number, number])
            : undefined
        const host =
          (position &&
            components.find((component) => containsPoint([footprint(component)], position))) ||
          target
        host.children.push(id)
        put({ ...child, parentId: host.id })
      }
      const unchangedFace =
        target.id === ceiling.id &&
        equal(target.polygon, ceiling.polygon) &&
        equal(
          target.holes.filter((_, i) => target.holeMetadata[i]?.source === 'room'),
          ceiling.holes.filter((_, i) => ceiling.holeMetadata[i]?.source === 'room'),
        )
      for (const [holeIndex, hole] of ceiling.holes.entries()) {
        const metadata = ceiling.holeMetadata[holeIndex] ?? { source: 'manual' as const }
        if (metadata.source === 'room' || metadata.source === 'floor-opening') continue
        if (
          metadata.source === 'manual' &&
          ceilingOpenings.some(
            (opening) =>
              area(intersection(hole, opening.polygon)) >=
              area([{ outer: hole, holes: [] }]) - 1e-6,
          )
        )
          continue
        for (const part of unchangedFace
          ? [{ outer: hole }]
          : intersection(hole, faces[index]!.clear)) {
          const host = unchangedFace
            ? { component: target, overlap: 1 }
            : components
                .map((component) => ({
                  component,
                  overlap: area(intersection(part.outer, component.polygon)),
                }))
                .sort((a, b) => b.overlap - a.overlap)[0]
          if (!host || host.overlap <= 1e-6) continue
          if (
            host.component.holes.some(
              (ring, i) =>
                equal(ring, part.outer) && equal(host.component.holeMetadata[i], metadata),
            )
          )
            continue
          host.component.holes.push(part.outer)
          host.component.holeMetadata.push(metadata)
        }
      }
    }
    if (!usedCeilings.has(ceiling.id)) {
      deleted.add(ceiling.id)
      // Removing the derived host must not silently destroy authored contents.
      if (!related.length)
        for (const id of ceiling.children) {
          const child = nodes[id]
          if (child && child.type !== 'element-type') put({ ...child, parentId: levelId })
        }
    }
  }
  for (const components of ceilingComponentsByFace.values())
    for (const ceiling of components) ceiling.children = [...new Set(ceiling.children)].sort()
  // A covered porch's posts and beam (`lib/porch-framing-sync`).
  const porchFraming = reconcilePorchFraming({
    levelId,
    nodes,
    previousNodes,
    zones: [
      ...new Map(
        [...allZones, ...next.values()].flatMap((zone) =>
          zone.type === 'zone' && !deleted.has(zone.id)
            ? [[zone.id, (next.get(zone.id) ?? zone) as ZoneNode] as const]
            : [],
        ),
      ).values(),
    ],
    plates: floorPlan.plates,
    current: (id) => next.get(id) ?? nodes[id],
    mintId,
  })
  for (const node of porchFraming.put) put(node)
  for (const id of porchFraming.delete) deleted.add(id)
  const spans = snapshot.rooms.flatMap((room) => room.spans)
  const outdoor = outdoorRoomIds(
    [...zoneByFace].map(([index, zone]) => {
      const current = (next.get(zone.id) ?? zone) as ZoneNode
      return {
        spans: faces[index]!.spans,
        hasCeiling: current.hasCeiling !== false,
        outdoor: isOutdoorRoom(current),
      }
    }),
  )
  // A room a railing fences off from the outside (a deck's guard) is outside too.
  for (const id of railingFencedRoomIds(spans, railingWallIds(walls))) outdoor.add(id)
  const spansByWallId = new Map<string, BoundarySpan[]>()
  for (const span of spans) {
    if (span.kind !== 'wall') continue
    const list = spansByWallId.get(span.boundaryId)
    if (list) list.push(span)
    else spansByWallId.set(span.boundaryId, [span])
  }
  for (const wall of walls) {
    if (wall.parentId !== levelId) continue
    const existing = next.get(wall.id)
    const current = existing ? ({ ...wall, ...existing } as WallNode) : wall
    const sides = classifyWallSidesFromBoundarySpans(wall, spansByWallId.get(wall.id), outdoor)
    if (existing || sides.frontSide !== current.frontSide || sides.backSide !== current.backSide) {
      put({ ...current, ...sides } as WallNode)
    }
  }
  // `nodes` is fixed through the loop: settle the covering context lazily once if any ceiling has an explicit height.
  let clampBound: ReturnType<typeof ceilingClampBounds> | undefined
  for (const ceiling of allCeilings) {
    if (deleted.has(ceiling.id)) continue
    const updated = (next.get(ceiling.id) ?? ceiling) as CeilingNode
    if (updated.height === undefined) continue
    clampBound ??= ceilingClampBounds(levelId, nodes)
    // A floor reassignment pins the ceiling's existing world height. Only a
    // physical covering floor can subsequently clamp that authored height.
    const height = Math.min(
      updated.height,
      clampBound(
        updated.polygon,
        updated.metadata.floorReassignmentHeight === true
          ? updated.height + CEILING_CLAMP_MARGIN
          : undefined,
      ),
    )
    if (height !== updated.height) put({ ...updated, height })
  }
  for (const node of units) {
    if (
      node.type === 'unit' &&
      node.members.some((id) => deleted.has(id as AnyNodeId) || retiredTo.has(id))
    )
      put({
        ...node,
        members: [...new Set(node.members.map((id) => retiredTo.get(id) ?? id))].filter(
          (id) => !deleted.has(id as AnyNodeId) && (next.has(id) || !!nodes[id]),
        ) as typeof node.members,
      })
  }
  const all = new Map<string, AnyNode>(
    [level, ...children, ...units].map((node) => [node.id, node]),
  )
  for (const id of deleted) all.delete(id)
  for (const [id, node] of next) if (!deleted.has(id as AnyNodeId)) all.set(id, node)
  const parentIds = new Set<string>([levelId])
  for (const [id, node] of next) {
    if (node.parentId) parentIds.add(node.parentId)
    if (nodes[id]?.parentId) parentIds.add(nodes[id]!.parentId!)
  }
  const childrenByParent = new Map<string, string[]>()
  for (const node of all.values()) {
    if (!node.parentId || !parentIds.has(node.parentId)) continue
    const list = childrenByParent.get(node.parentId)
    if (list) list.push(node.id)
    else childrenByParent.set(node.parentId, [node.id])
  }
  for (const parentId of parentIds) {
    const parent = all.get(parentId) ?? nodes[parentId]
    if (!(parent && 'children' in parent && Array.isArray(parent.children))) continue
    const childIds = parent.children.filter(
      (id) => !deleted.has(id as AnyNodeId) && (all.get(id) ?? nodes[id])?.parentId === parentId,
    )
    const childIdSet = new Set<string>(childIds)
    const added = (childrenByParent.get(parentId) ?? []).filter((id) => !childIdSet.has(id)).sort()
    if (added.length || childIds.length !== parent.children.length)
      put({ ...parent, children: [...childIds, ...added] } as AnyNode)
  }
  const patches: NodePatch[] = []
  for (const [id, node] of [...next].sort(([a], [b]) => compareIds(a, b))) {
    if (deleted.has(id as AnyNodeId)) continue
    const before = nodes[id]
    if (before) {
      const data: Record<string, unknown> = {}
      for (const key of new Set([...Object.keys(before), ...Object.keys(node)])) {
        const value = (node as unknown as Record<string, unknown>)[key]
        if (!equal((before as unknown as Record<string, unknown>)[key], value))
          data[key] = omitUndefined(value)
      }
      if (Object.keys(data).length)
        patches.push({ op: 'update', id: node.id, data: data as Partial<AnyNode> })
    } else patches.push({ op: 'create', node: omitUndefined(node) })
  }
  for (const id of [...deleted].sort()) patches.push({ op: 'delete', id })
  if (floorPreviewCache?.commitRooms) {
    const activeFaceKeys = new Set(faces.map((face) => face.key))
    for (const key of floorPreviewCache.commitRooms.keys()) {
      if (!activeFaceKeys.has(key)) floorPreviewCache.commitRooms.delete(key)
    }
  }
  return {
    patches,
    snapshot,
    events,
    metrics: {
      levelId,
      totalRooms: extracted.length,
      retainedRooms: retained.size,
      recomputedRooms: Math.max(0, extracted.length - retained.size),
    },
  }
}

export function createLevelStructurePreview(levelId: string, nodes: SceneNodes) {
  const level = nodes[levelId]
  const draft: Record<string, AnyNode> = {}
  const sceneNodes = Object.values(nodes)
  const boundingWalls = sceneNodes.some((node) => node.type === 'wall' && node.top)
    ? verticalLevelIndexes(nodes).boundingLevels.get(levelId)
    : undefined
  const stackLevels = new Set(
    sceneNodes
      .filter((node) => node.type === 'level' && node.parentId === level?.parentId)
      .map((node) => node.id),
  )
  const levelSlabs = new Set<string>(
    sceneNodes
      .filter((node) => node.type === 'slab' && node.parentId === levelId)
      .map((node) => node.id),
  )
  // Everything the level's reconciliation reads, as the commit sees it: stack
  // context for explicit-height clamps and floor planes, hosted children for
  // partitioning, openings (doorway steps) and stairs landing on the level's
  // plates. Only a copy of the level, so a large scene never slows a drag.
  for (const node of sceneNodes) {
    if (
      boundingWalls?.has(node.id) ||
      node.id === levelId ||
      node.parentId === levelId ||
      stackLevels.has(node.id) ||
      node.id === level?.parentId ||
      (node.type === 'slab' && node.parentId && stackLevels.has(node.parentId as AnyNodeId)) ||
      (node.type === 'unit' && node.parentId === level?.parentId) ||
      (node.type === 'stair' && node.deckSlabId && levelSlabs.has(node.deckSlabId))
    )
      draft[node.id] = node
  }
  for (const node of Object.values(draft)) {
    if (node.type !== 'ceiling' && node.type !== 'wall' && node.type !== 'stair') continue
    for (const id of node.children) if (nodes[id]) draft[id] = nodes[id]!
  }
  const baselineWalls = Object.values(draft).filter(
    (node): node is WallNode => node.type === 'wall',
  )
  const baselineSeparators = Object.values(draft).filter(
    (node): node is SeparatorNode => node.type === 'separator',
  )
  const baselineFaces = floorRoomFaces([...baselineWalls, ...baselineSeparators])
  const baselineZones = Object.values(draft).filter(
    (node): node is ZoneNode => node.type === 'zone',
  )
  const baselineMiters = getCachedLevelMiters(levelId, baselineWalls)
  const baselineFootprints = new Map(
    baselineWalls.map((wall) => [
      wall.id,
      getWallPlanFootprint(wall, baselineMiters).map(({ x, y }): [number, number] => [x, y]),
    ]),
  )
  const previewBaseline: StructurePreviewBaseline = {
    topology: topologyKey(baselineFaces),
    rooms: new Map(),
    slabs: Object.values(draft)
      .filter((node): node is SlabNode => node.type === 'slab' && node.parentId === levelId)
      .map((slab) => SlabNode.parse(slab)),
    floors: { polygons: new Map() },
  }
  // Unadopted zones and stacked rooms need the ordinary adoption and ceiling-cut pass.
  if (
    baselineZones.every(
      (zone) => zone.autoFromWalls && zone.spaceRole === 'room' && zone.floor?.support !== 'open',
    )
  ) {
    for (const face of baselineFaces) {
      const matches = baselineZones.filter(
        (zone) => equal(zone.polygon, face.referencePolygon) && equal(zone.holes, face.holes),
      )
      if (matches.length !== 1) continue
      const zone = matches[0]!
      const clear = difference(
        { outer: face.referencePolygon, holes: face.holes },
        union(
          [
            ...new Set(
              face.spans.filter((span) => span.kind === 'wall').map((span) => span.boundaryId),
            ),
          ].flatMap((id) =>
            baselineFootprints.has(id as WallNode['id'])
              ? [baselineFootprints.get(id as WallNode['id'])!]
              : [],
          ),
        ),
      ).sort((a, b) => area([b]) - area([a]))[0] ?? { outer: [], holes: [] }
      previewBaseline.rooms.set(face.id, {
        walls: roomWallsKey(face, draft, baselineFootprints),
        room: {
          zoneId: zone.id,
          polygon: zone.polygon,
          holes: zone.holes,
          clear,
          spans: face.spans,
        },
      })
    }
  }
  let wallIds = new Set<WallNode['id']>(
    Object.values(draft)
      .filter((node): node is WallNode => node.type === 'wall' && node.parentId === levelId)
      .map((node) => node.id),
  )
  let separatorIds = new Set<string>(
    Object.values(draft)
      .filter((node) => node.type === 'separator' && node.parentId === levelId)
      .map((node) => node.id),
  )
  // `separators`, when given, are the level's invisible walls as the gesture
  // leaves them (an invisible-wall push); left out, the stored ones stand.
  return (walls: readonly WallNode[], separators?: readonly SeparatorNode[]) => {
    const currentIds = new Set<WallNode['id']>()
    for (const wall of walls) {
      if (wall.parentId !== levelId && !boundingWalls?.has(wall.id)) continue
      if (wall.parentId === levelId) currentIds.add(wall.id)
      if (draft[wall.id] !== wall) draft[wall.id] = wall
    }
    // A level wall left out is one the gesture removes.
    for (const id of wallIds) if (!currentIds.has(id)) delete draft[id]
    wallIds = currentIds
    if (separators) {
      const current = new Set<string>()
      for (const separator of separators) {
        if (separator.parentId !== levelId) continue
        current.add(separator.id)
        if (draft[separator.id] !== separator) draft[separator.id] = separator
      }
      for (const id of separatorIds) if (!current.has(id)) delete draft[id]
      separatorIds = current
    }
    let id = 0
    // The stored surfaces are the committed reconciliation; only what the
    // moved walls reshape differs from them.
    return reconcileLevelStructure({
      levelId,
      nodes: draft,
      previewBaseline,
      mintId: (kind) => `${kind}_preview_${id++}`,
    }).patches.flatMap((patch) =>
      patch.op === 'update' &&
      (nodes[patch.id]?.type === 'zone' ||
        nodes[patch.id]?.type === 'ceiling' ||
        nodes[patch.id]?.type === 'slab')
        ? [patch]
        : [],
    )
  }
}
