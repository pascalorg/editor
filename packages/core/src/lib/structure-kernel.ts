import { finishSteps } from '../ingress/steps'
import { levelBoundaries } from '../intent/graph'
import { roomBoundaryMode } from '../registry/room-boundaries'
import { queryNodes } from '../runtime/node-queries'
import { hasImmutableNodeBase } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId, WallNode } from '../schema'
import { isNativeSlab, isNativeStair, isNativeWall } from '../schema/element-base-kinds'
import { CeilingNode } from '../schema/nodes/ceiling'
import type { SlabNode } from '../schema/nodes/slab'
import type { SurfacePaintRegion } from '../schema/nodes/surface-paint-region'
import type { ZoneNode } from '../schema/nodes/zone'
import { ceilingRoomTop, resolveCeilingHeight } from '../services/level-height'
import { getStoredLevelHeight, wallReachesStorey } from '../services/storey'
import { openingRings } from '../systems/shaft-openings'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import {
  calculateWallMiters,
  getWallPlanFootprint,
  type WallMiterData,
} from '../systems/wall/wall-footprint'
import { omitUndefined } from '../utils/omit-undefined'
import { absorbWallSeparators } from './absorb-wall-separators'
import {
  automaticCeilingName,
  isAuthoredRoom,
  isAuthoredSurface,
  leftOf,
  outlineOf,
  partOf,
  surfaceSettings,
  withOpenings,
} from './authored-surface'
import { resolvedFootprintPlane } from './floor-foundation-datum'
import { type FloorOpeningIndex, openingsForSurface } from './floor-opening-intent'
import { floorPlateId } from './floor-plate-id'
import {
  buildFloorPlates,
  type FloorPlatePreviewCache,
  parseLinkedPlate,
  warnPlateFailure,
} from './floor-plates'
import { floorRoomFaces } from './floor-room-faces'
import { type FloorStepOverride, remapFloorStepOverrideKeys } from './floor-step-finish'
import { comparePlaces } from './level-footprints'
import { newZone } from './new-zone'
import { isOutdoorRoom, nextOutdoorRoomName, OUTDOOR_ROOM_DEFAULTS } from './outdoor-room'
import {
  area,
  containsPoint,
  difference,
  intersection,
  type Polygon,
  parted,
  type Ring,
  union,
} from './polygon-boolean'
import { polygonInteriorPoint } from './polygon-label'
import { reconcilePorchFraming } from './porch-framing-sync'
import { railingFencedRoomIds, railingWallIds } from './railing-rooms'
import type { ExtractedRoom } from './room-graph'
import { roomNameAllocator } from './room-name'
import type { BoundaryNode, BoundarySpan } from './room-topology-index'
import { mezzanineCeiling } from './room-volume'
import {
  adoptableFace,
  compareAdoptionFits,
  compareExistingRooms,
  type ZoneFaceFit,
  zoneFaceFits,
} from './room-zone-adoption'
import {
  ceilingsOfRooms,
  facesOfRooms,
  heirOf,
  isWorkedOn,
  objectsAfter,
  objectsOnSurfaces,
  placeLeftOpen,
  type Standing,
  surfaceUsers,
  withOutlineBefore,
} from './surface-owners'
import { asRecords, layered, without } from './surface-paint'

export const ORPHAN_MERGE_COVERAGE_THRESHOLD = 0.6

const parsedSlabCache = new WeakMap<SlabNode, SlabNode>()
function parseSlabCached(slab: SlabNode, immutable: boolean): SlabNode {
  if (!immutable || !Object.isFrozen(slab)) return parseLinkedPlate(slab)
  const cached = parsedSlabCache.get(slab)
  if (cached) return cached
  const parsed = parseLinkedPlate(slab)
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

function wallFootprintsOf(walls: readonly WallNode[], miters: WallMiterData): Map<string, Ring> {
  return new Map(
    walls.map((wall) => [
      wall.id,
      getWallPlanFootprint(wall, miters).map(({ x, y }): [number, number] => [x, y]),
    ]),
  )
}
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
  }
  if (!footprints.length) return polygon
  for (const fp of footprints.sort(comparePlaces)) key += `#${ringKey(fp)}`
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
 * A room's ceiling outline: its face minus the boundary walls that rise to the
 * storey plane above it. An explicit-height wall (half wall, parapet,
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
  levelId: string,
  nodes: SceneNodes,
  wallFootprints: ReadonlyMap<string, Ring>,
): Polygon[] {
  const reaching: Ring[] = []
  if (!aboveStorey) {
    for (const id of face.boundaryWallIds) {
      const wall = nodes[id]
      if (isNativeWall(wall) && wallFootprints.has(id) && wallReachesStorey(wall, levelId, nodes)) {
        reaching.push(wallFootprints.get(id)!)
      }
    }
  }
  if (!reaching.length) return [face.polygon]
  reaching.sort(comparePlaces)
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
  const railing = (span: BoundarySpan) => span.mode === 'body' && railingIds.has(span.boundaryId)
  const { exposed } = openLineExposure(rooms, (span) => span.mode === 'line' || railing(span))
  const spanLength = (span: BoundarySpan) => (span.t1 - span.t0) * lengthOf(span.boundaryId)
  const types = new Map<string, 'porch' | 'deck'>()
  for (const room of rooms) {
    let open = 0
    let walled = 0
    let invisible = false
    for (const span of room.spans) {
      if (span.mode === 'body' && !railing(span)) walled += spanLength(span)
      else if (exposed(span)) {
        open += spanLength(span)
        invisible ||= span.mode === 'line'
      }
    }
    if (room.spans[0] && open > 0 && open >= walled - 1e-6)
      types.set(room.spans[0].roomId, invisible ? 'porch' : 'deck')
  }
  return types
}

/** Each separator span's spans across it, and whether any stretch of it has none. */
function separatorExposure(rooms: readonly { spans: readonly BoundarySpan[] }[]) {
  return openLineExposure(rooms, (span) => span.mode === 'line')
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
    declared.has(id) || spans.some((span) => span.mode === 'line' && exposed(span)) ? [id] : [],
  )
  const outdoor = new Set(queue)
  for (let id = queue.pop(); id !== undefined; id = queue.pop())
    for (const span of open.get(id)!)
      if (span.mode === 'line')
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

/**
 * Rooms an edit leaves as they are: their walls, their face and their zone are the ones the last
 * pass settled, and no other zone lies over them. They keep their zone without being matched
 * again. What the walls' joints cut off them is worked out again for every room.
 */
function untouchedRooms({
  nodes,
  previousNodes,
  zones,
  extracted,
}: {
  nodes: SceneNodes
  previousNodes: SceneNodes
  zones: readonly ZoneNode[]
  extracted: readonly ExtractedRoom[]
}): Map<string, ZoneNode> {
  const untouched = new Map<string, ZoneNode>()
  if (extracted.length === 0 || zones.length === 0) return untouched
  const zoneBoxes = zones.map((zone) => ringBox(zone.polygon))
  const zonesByOuterKey = new Map<string, number[]>()
  for (let i = 0; i < zones.length; i += 1) {
    const zone = zones[i]!
    if (!zone.autoFromWalls || zone.spaceRole !== 'room' || zone.enclosureStatus !== 'enclosed')
      continue
    const key = ringKey(zone.polygon)
    const list = zonesByOuterKey.get(key)
    if (list) list.push(i)
    else zonesByOuterKey.set(key, [i])
  }
  const immutableNodes = hasImmutableNodeBase(nodes)
  for (const face of extracted) {
    if (face.spans.some((span) => span.mode !== 'body')) continue
    const boundaryWallIds = [
      ...new Set(face.spans.map((span) => span.boundaryId as ZoneNode['boundaryWallIds'][number])),
    ].sort()
    if (boundaryWallIds.some((id) => previousNodes[id] !== nodes[id])) continue
    const facePolygon: Polygon = { outer: face.referencePolygon, holes: face.holes }
    const candidates = zonesByOuterKey.get(ringKey(face.referencePolygon))
    if (candidates?.length !== 1) continue
    const zIdx = candidates[0]!
    const zone = zones[zIdx]!
    if (
      previousNodes[zone.id] !== nodes[zone.id] ||
      !holesEqual(zone.holes ?? [], face.holes) ||
      !sameStringArray(zone.boundaryWallIds, boundaryWallIds) ||
      (zone.boundarySeparatorIds?.length ?? 0) > 0 ||
      !(zone.seed && containsPoint([facePolygon], zone.seed))
    )
      continue
    const faceBox = zoneBoxes[zIdx]!
    const overlapFace = {
      key: face.id,
      polygon: facePolygon,
      box: faceBox,
      area: area([facePolygon]),
    }
    const overlapped = zones.some((other, i) => {
      if (i === zIdx || !boxesOverlap(zoneBoxes[i]!, faceBox)) return false
      const polygon = footprint(other)
      return (
        cachedZoneFaceIou(
          other,
          polygon,
          overlapFace,
          zoneBoxes[i]!,
          area([polygon]),
          immutableNodes,
        ) > 0
      )
    })
    if (!overlapped) untouched.set(face.id, zone)
  }
  return untouched
}

/** Whether a room that stays as it was already has the ceiling its walls leave it. */
function keepsCeiling({
  zone,
  face,
  nodes,
  previousNodes,
  aboveStorey,
  linked,
  obstacles,
  wallFootprints,
}: {
  zone: ZoneNode
  face: { polygon: Polygon; box: BBox; boundaryWallIds: readonly WallNode['id'][] }
  nodes: SceneNodes
  previousNodes: SceneNodes
  aboveStorey: (ceiling: CeilingNode, polygon: Ring) => boolean
  linked: readonly CeilingNode[]
  obstacles: readonly BBox[]
  wallFootprints: ReadonlyMap<string, Ring>
}): boolean {
  if (zone.hasCeiling === false) return linked.length === 0
  if (linked.length !== 1 || obstacles.some((box) => boxesOverlap(box, face.box))) return false
  const ceiling = linked[0]!
  if (
    previousNodes[ceiling.id] !== nodes[ceiling.id] ||
    (ceiling.openingIds?.length ?? 0) > 0 ||
    !ceiling.holes.every((_, i) => ceiling.holeMetadata[i]?.source === 'room') ||
    !ceiling.children.every((childId) => previousNodes[childId] === nodes[childId])
  )
    return false
  const surface = ceilingSurface(
    face,
    aboveStorey(ceiling, face.polygon.outer),
    zone.parentId!,
    nodes,
    wallFootprints,
  )
  return surface.length === 1 && polygonsEqual(footprint(ceiling), surface[0]!)
}

/** The ceiling of a room that had none: as the walls make it, or as the one it is a piece of. */
function newCeiling(
  levelId: string,
  id: string,
  room: ZoneNode,
  pieceOf: CeilingNode | undefined,
  nodes: SceneNodes,
): CeilingNode {
  const settings = pieceOf ? surfaceSettings(pieceOf, nodes[pieceOf.zoneId ?? '']?.name) : {}
  const automatic = settings.name ? undefined : automaticCeilingName(room.name)
  return CeilingNode.parse({
    ...settings,
    ...automatic,
    metadata: { ...(settings.metadata as object), ...automatic?.metadata },
    id,
    parentId: levelId,
    polygon: [],
  })
}

/** Where rooms stood, their walls included. */
function openPlace(rooms: readonly ZoneNode[], nodes: SceneNodes): Polygon[] {
  return union(
    rooms.flatMap((room) => {
      const thickness = room.boundaryWallIds.map((id) => {
        const wall = nodes[id]
        return isNativeWall(wall) ? (wall.thickness ?? 0) : 0
      })
      const half = Math.max(0.3, ...thickness) / 2
      return [
        footprint(room),
        ...room.polygon.map((from, i): Ring => {
          const to = room.polygon[(i + 1) % room.polygon.length]!
          const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1
          const x = ((to[0] - from[0]) / length) * half
          const z = ((to[1] - from[1]) / length) * half
          return [
            [from[0] - x - z, from[1] - z + x],
            [to[0] + x - z, to[1] + z + x],
            [to[0] + x + z, to[1] + z - x],
            [from[0] - x + z, from[1] - z - x],
          ]
        }),
      ]
    }),
  )
}

type LevelResult = {
  patches: NodePatch[]
  snapshot: LevelStructureSnapshot
  events: StructureEvent[]
  metrics: LevelStructureMetrics
}
export function reconcileLevelStructure(
  input: Parameters<typeof planLevelStructure>[0],
): LevelResult {
  return finishSteps(reconcileLevelStructureSteps(input))
}
export function* reconcileLevelStructureSteps(
  input: Parameters<typeof planLevelStructure>[0],
): Generator<void, LevelResult> {
  try {
    const absorbed = absorbWallSeparators(input.nodes, input.levelId, () =>
      input.mintId('separator'),
    )
    const result = yield* planLevelStructure({
      ...input,
      nodes: absorbed.nodes,
      extractedRooms: absorbed.patches.length ? undefined : input.extractedRooms,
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

function* planLevelStructure({
  levelId,
  nodes,
  previousNodes,
  mintId,
  openingIndex,
  extractedRooms,
  floorPreviewCache,
}: {
  levelId: string
  nodes: SceneNodes
  previousNodes?: SceneNodes
  mintId: (kind: 'zone' | 'ceiling' | 'slab' | 'separator' | 'column' | 'beam') => string
  openingIndex?: FloorOpeningIndex
  extractedRooms?: ExtractedRoom[]
  floorPreviewCache?: FloorPlatePreviewCache
}): Generator<void, LevelResult> {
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
  const walls = children.filter(isNativeWall)
  const boundaries = children.filter((node): node is BoundaryNode => !!roomBoundaryMode(node))
  const onlyWalls = boundaries.length === walls.length
  const allZones = children.filter((node): node is ZoneNode => node?.type === 'zone')
  const stacked = allZones.filter(
    (zone) => zone.spaceRole === 'room' && zone.floor?.support === 'open',
  )
  const zones = allZones.filter((zone) => !stacked.includes(zone))
  const allCeilings = children.filter((node): node is CeilingNode => node.type === 'ceiling')
  const ceilings = allCeilings.filter((node) => node.boundary === 'auto')
  const extracted = extractedRooms && onlyWalls ? extractedRooms : floorRoomFaces(boundaries)
  const ceilingOpenings = openingsForSurface(nodes, levelId, 'ceiling', openingIndex)
  const ceilingOpeningBoxes = new Map(
    ceilingOpenings.map((opening) => [opening.id, ringBox(opening.polygon)]),
  )
  // Merges, splits, islands and mezzanines still use the full identity/partition rules.
  const untouched =
    previousNodes && stacked.length === 0 && onlyWalls
      ? untouchedRooms({ nodes, previousNodes, zones, extracted })
      : new Map<string, ZoneNode>()
  const faces = [...extracted]
    .sort((a, b) => compareIds(a.id, b.id))
    .map((room) => {
      const polygon = { outer: room.referencePolygon, holes: room.holes }
      return {
        key: room.id,
        polygon,
        box: ringBox(polygon.outer),
        area: area([polygon]),
        spans: room.spans,
        boundaryWallIds: [
          ...new Set(
            room.spans
              .filter((span) => span.mode === 'body')
              .map((span) => span.boundaryId as ZoneNode['boundaryWallIds'][number]),
          ),
        ].sort(),
        boundarySeparatorIds: [
          ...new Set(
            room.spans.filter((span) => span.mode === 'line').map((span) => span.boundaryId),
          ),
        ].sort(),
      }
    })
  // A hand-drawn zone is judged against the clear floor before anyone knows which walls stand
  // outside, so that the zone a face takes never hangs on what an earlier pass wrote on the walls.
  let drawnFaces: Array<(typeof faces)[number] & { clear: Polygon }> | undefined
  const facesForDrawnZones = () => {
    if (!drawnFaces) {
      const footprints = wallFootprintsOf(
        walls,
        calculateWallMiters(
          walls.map((wall) => ({ ...wall, frontSide: 'unknown', backSide: 'unknown' })),
        ),
      )
      drawnFaces = faces.map((face) => ({
        ...face,
        clear: cachedClearPolygon(face.polygon, face.boundaryWallIds, footprints),
      }))
    }
    return drawnFaces
  }
  const faceIndexByZoneId = new Map<string, number>(
    faces.flatMap((face, index) => {
      const zone = untouched.get(face.key)
      return zone ? [[zone.id, index] as const] : []
    }),
  )
  const next = new Map<string, AnyNode>()
  const deleted = new Set<AnyNodeId>()
  for (const child of children)
    if (
      child.type === 'floor-opening' &&
      child.source === 'stair' &&
      child.ownerId &&
      !isNativeStair(nodes[child.ownerId])
    )
      deleted.add(child.id)
  const put = (node: AnyNode) => next.set(node.id, node)
  const preferred = new Map<string, number>()
  const adoptionFits = new Map<string, ZoneFaceFit>()
  const scores = new Map<string, number[]>()
  const immutableNodesForIou = hasImmutableNodeBase(nodes)
  const overlapsOf = (zone: ZoneNode) => {
    let overlaps = scores.get(zone.id)
    if (!overlaps) {
      const polygon = footprint(zone)
      const box = ringBox(polygon.outer)
      const zoneArea = area([polygon])
      overlaps = faces.map((face) =>
        // Nothing but its own zone lies over an untouched room.
        untouched.has(face.key)
          ? 0
          : cachedZoneFaceIou(zone, polygon, face, box, zoneArea, immutableNodesForIou),
      )
      scores.set(zone.id, overlaps)
    }
    return overlaps
  }
  for (const zone of zones) {
    yield
    const keptIndex = faceIndexByZoneId.get(zone.id)
    if (keptIndex !== undefined) {
      preferred.set(zone.id, keptIndex)
      continue
    }
    if (zone.autoFromWalls && zone.spaceRole === 'room') continue
    // Hand-drawn zones follow the load migration's adoption rule.
    const fit = adoptableFace(zoneFaceFits(zone, facesForDrawnZones(), overlapsOf(zone)))
    if (fit) {
      preferred.set(zone.id, fit.face)
      adoptionFits.set(zone.id, fit)
    }
  }
  for (const [id, face] of facesOfRooms(
    zones.filter((zone) => zone.autoFromWalls && zone.spaceRole === 'room'),
    faces,
    { known: faceIndexByZoneId, overlapsOf: (room) => overlapsOf(room as ZoneNode) },
  )) {
    preferred.set(id, face)
    // An open room whose place an untouched room has now goes into that one.
    if (!faceIndexByZoneId.has(id)) untouched.delete(faces[face]!.key)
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
        boundaries.map((boundary) => [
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
  for (const [index, face] of faces.entries()) {
    yield
    const kept = untouched.get(face.key)
    if (kept) {
      zoneByFace.set(index, kept)
      sourceByFace.set(index, kept)
      continue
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
          (zone) => zone.autoFromWalls && zone.spaceRole === 'room' && overlapsOf(zone)[index]! > 0,
        )
        .sort(
          (a, b) =>
            overlapsOf(b)[index]! - overlapsOf(a)[index]! ||
            comparePlaces(a.polygon, b.polygon) ||
            compareIds(a.id, b.id),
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
            top: source?.top,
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
    if (!survivor) events.push({ type: 'created', zoneId: zone.id })
    else if (!survivor.autoFromWalls || survivor.spaceRole !== 'room')
      events.push({ type: 'adopted', zoneId: zone.id })
    else if (survivor.enclosureStatus === 'open') events.push({ type: 'reopened', zoneId: zone.id })
    for (const retired of contenders.slice(1)) {
      deleted.add(retired.id)
      retiredTo.set(retired.id, zone.id)
      events.push({ type: 'retired', zoneId: retired.id, survivorId: zone.id })
    }
  }
  for (const zone of zones) {
    yield
    if (preferred.has(zone.id) || !zone.autoFromWalls || zone.spaceRole !== 'room') continue
    // Walls are of the rooms they close, or of none.
    put({ ...zone, enclosureStatus: 'open', boundaryWallIds: [], boundarySeparatorIds: [] })
    if (zone.enclosureStatus !== 'open') events.push({ type: 'opened', zoneId: zone.id })
  }
  const objects = [
    ...children.filter((node) => roomBoundaryMode(node) !== 'body' && !isNativeSlab(node)),
    ...allCeilings.flatMap(({ children: hung }) => hung.flatMap((id) => nodes[id] ?? [])),
  ]
  const opened = zones.filter(
    (zone) =>
      zone.autoFromWalls &&
      zone.spaceRole === 'room' &&
      (!preferred.has(zone.id) || zone.enclosureStatus === 'open'),
  )
  const standing: Standing = opened.length ? objectsOnSurfaces(objects, nodes, levelId) : new Map()
  /** The point a room is known by stays as long as it is in it. */
  const reshape = (id: string, { outer: polygon, holes }: Polygon) => {
    const zone = next.get(id) as ZoneNode
    const seed =
      zone.seed && containsPoint([{ outer: polygon, holes }], zone.seed)
        ? zone.seed
        : polygonInteriorPoint({ polygon, holes })
    put({ ...zone, polygon, holes, seed })
  }
  /** A part of a room that stands open by itself, with what of its paint lies in it. */
  const openPart = (room: ZoneNode, part: Polygon) => {
    const within = (regions: SurfacePaintRegion[] | undefined) =>
      regions?.flatMap((region) =>
        asRecords(region, intersection(region.polygon, part), new Set([region.id])),
      )
    const zone: ZoneNode = {
      ...room,
      id: mintId('zone') as ZoneNode['id'],
      name: nextRoomName(),
      roomNumber: '',
      enclosureStatus: 'open',
      polygon: part.outer,
      holes: part.holes,
      seed: polygonInteriorPoint({ polygon: part.outer, holes: part.holes }),
      boundaryWallIds: [],
      boundarySeparatorIds: [],
      ...(room.floor?.regions && {
        floor: { ...room.floor, regions: within(room.floor.regions) },
      }),
      ...(room.ceiling?.regions && {
        ceiling: { ...room.ceiling, regions: within(room.ceiling.regions) },
      }),
      wallOverrides: undefined,
    }
    put(zone)
    events.push({ type: 'opened', zoneId: zone.id })
    return zone
  }
  /** Takes what is painted in a place from a room. */
  const unpaint = (id: string, place: Polygon[]) => {
    if (!place.length) return
    for (const side of ['floor', 'ceiling'] as const) {
      const zone = next.get(id) as ZoneNode
      const { regions } = zone[side] ?? {}
      if (regions?.length)
        put({ ...zone, [side]: { ...zone[side], regions: without(regions, place) } } as ZoneNode)
    }
  }
  /** What stays open of a room once walls close some of its place, each with the room it was part of. */
  const leftOpen: { zone: ZoneNode; of: string }[] = []
  /** The floors and ceilings a person did something to, by the open room that has or had them. */
  const workedOf = new Map<string, readonly (SlabNode | CeilingNode)[]>()
  for (const room of opened) {
    const closedAgain = preferred.has(room.id)
    const box = ringBox(room.polygon)
    const surfaces = [
      ...(room.hasFloor === false
        ? []
        : children.filter(
            (node): node is SlabNode => isNativeSlab(node) && !!node.zoneIds?.includes(room.id),
          )),
      ...(room.hasCeiling === false ? [] : ceilings.filter(({ zoneId }) => zoneId === room.id)),
    ].filter((surface) => isAuthoredSurface(surface, [room], standing.has(surface.id)))
    workedOf.set(room.id, surfaces)
    const { parts: left, authored } = placeLeftOpen(room, faces, surfaces, standing)
    if (!closedAgain) {
      const taken = faces.some(
        (face) =>
          boxesOverlap(face.box, box) && area(intersection(footprint(room), face.polygon)) > 1e-3,
      )
      if (!taken) continue
      const own = isAuthoredRoom(room, surfaces) ? (authored[0] ?? left[0]) : undefined
      if (!own) {
        next.delete(room.id)
        deleted.add(room.id)
        continue
      }
      reshape(room.id, own)
    }
    for (const part of closedAgain ? authored : authored.slice(1)) {
      const zone = openPart(room, part)
      workedOf.set(zone.id, surfaces)
      leftOpen.push({ zone, of: room.id })
    }
  }
  /** What of the place of a room is another's now: that has what is painted there. */
  const gave: { of: string; to: string; place: Polygon }[] = leftOpen.map(({ zone, of }) => ({
    of,
    to: zone.id,
    place: footprint(zone),
  }))
  for (const [index, { id: to }] of zoneByFace) {
    const { key, polygon: place } = faces[index]!
    if (untouched.has(key)) continue
    const source = sourceByFace.get(index)
    for (const room of new Set([...(source ? [source] : []), ...opened])) {
      if (room.id === to || retiredTo.get(room.id) === to) continue
      if (room === source || area(intersection(footprint(room), place)) > 1e-3)
        gave.push({ of: room.id, to, place })
    }
  }
  const givenBy = (id: string) => gave.flatMap(({ of, place }) => (of === id ? [place] : []))
  // Partition spatial intent with the same faces used for identity, including holes.
  for (const [index, zone] of zoneByFace) {
    yield
    if (untouched.has(faces[index]!.key)) continue
    const source = sourceByFace.get(index)
    if (!source) continue
    const face = faces[index]!
    // What the room itself has comes last, over that of those it took in.
    const contributors = zones
      .filter((candidate) => candidate.id === source.id || retiredTo.get(candidate.id) === zone.id)
      .sort(
        (a, b) =>
          Number(a.id === source.id) - Number(b.id === source.id) ||
          comparePlaces(a.polygon, b.polygon),
      )
    // What is painted on part of a floor or ceiling stays as it was painted: a room that only
    // changes shape shows what lies within it, and shows the rest again when its walls go back.
    // What lies in the place of another goes over to that, and the room itself keeps the rest.
    const given = new Set(gave.flatMap(({ of, to }) => (to === zone.id ? [of] : [])))
    const stood = zones.filter((room) => given.has(room.id) && !contributors.includes(room))
    const sameRoom = contributors.length === 1 && source.id === zone.id && !givenBy(zone.id).length
    const partition = (pick: (zone: ZoneNode) => SurfacePaintRegion[] | undefined) =>
      ![...stood, ...(sameRoom ? [] : contributors)].some((room) => pick(room)?.length)
        ? pick(source)
        : layered(
            [...stood, ...contributors]
              .flatMap((candidate) =>
                (pick(candidate) ?? []).map((region) => ({ region, of: candidate.id })),
              )
              .flatMap(({ region, of }, _, all) =>
                asRecords(
                  region,
                  given.has(of)
                    ? intersection(region.polygon, face.polygon)
                    : difference(region.polygon, givenBy(of)),
                  new Set(all.map(({ region: { id } }) => id)),
                ),
              ),
          )
    const regions = partition((candidate) => candidate.floor?.regions)
    const ceilingRegions = partition((candidate) => candidate.ceiling?.regions)
    const overrides = [...stood, ...contributors]
      .flatMap((candidate) => candidate.wallOverrides ?? [])
      .filter((override) =>
        face.spans.some(
          (span) => span.boundaryId === override.wallId && span.face === override.face,
        ),
      )
    if (regions) zone.floor = { ...zone.floor, regions }
    if (ceilingRegions) zone.ceiling = { ...zone.ceiling, regions: ceilingRegions }
    if (overrides.length || contributors.some((candidate) => candidate.wallOverrides))
      zone.wallOverrides = [
        ...new Map(
          overrides.map((override) => [`${override.wallId}:${override.face}`, override]),
        ).values(),
      ]
    // Doorway step paint follows its doors into the merged room; the room's own
    // paint wins a doorway both stored.
    const merged = [...contributors, ...stood.filter(({ id }) => deleted.has(id))]
    if (merged.some((candidate) => candidate.id !== zone.id && candidate.floorStepOverrides)) {
      const steps = new Map<string, FloorStepOverride>()
      for (const candidate of [zone, ...merged])
        for (const entry of candidate.floorStepOverrides ?? []) {
          const id = `${entry.key}#${entry.step ?? ''}`
          if (!steps.has(id)) steps.set(id, entry)
        }
      zone.floorStepOverrides = [...steps.values()]
    }
  }
  for (const { id } of opened) if (!preferred.has(id) && !deleted.has(id)) unpaint(id, givenBy(id))
  // A step keyed by a room that merged into another now looks at the survivor.
  if (retiredTo.size)
    for (const candidate of allZones) {
      if (deleted.has(candidate.id)) continue
      const current = (next.get(candidate.id) ?? candidate) as ZoneNode
      const remapped = remapFloorStepOverrideKeys(current, retiredTo)
      if (remapped) put(remapped)
    }
  // Which side of a wall is outdoors decides how it joins its neighbours at a corner, so the walls
  // learn their sides before the joints, and the floors and ceilings after them.
  const spans = faces.flatMap((face) => face.spans)
  const outdoor = outdoorRoomIds(
    [...zoneByFace].map(([index, zone]) => ({
      spans: faces[index]!.spans,
      hasCeiling: zone.hasCeiling !== false,
      outdoor: isOutdoorRoom(zone),
    })),
  )
  // A room a railing fences off from the outside (a deck's guard) is outside too.
  for (const id of railingFencedRoomIds(spans, railingWallIds(walls))) outdoor.add(id)
  const spansByWallId = new Map<string, BoundarySpan[]>()
  for (const span of spans) {
    if (span.mode !== 'body') continue
    const list = spansByWallId.get(span.boundaryId)
    if (list) list.push(span)
    else spansByWallId.set(span.boundaryId, [span])
  }
  const sidedWalls: WallNode[] = []
  for (const wall of walls) {
    yield
    const sides = classifyWallSidesFromBoundarySpans(wall, spansByWallId.get(wall.id), outdoor)
    if (
      wall.parentId !== levelId ||
      (sides.frontSide === wall.frontSide && sides.backSide === wall.backSide)
    ) {
      sidedWalls.push(wall)
      continue
    }
    const sided = { ...wall, ...sides }
    put(sided)
    sidedWalls.push(sided)
  }
  const miters = getCachedLevelMiters(levelId, sidedWalls)
  const wallFootprints = wallFootprintsOf(sidedWalls, miters)
  const clears = faces.map((face) => {
    const clear = cachedClearPolygon(face.polygon, face.boundaryWallIds, wallFootprints)
    return { clear, box: ringBox(clear.outer), area: clear.outer.length >= 3 ? area([clear]) : 0 }
  })
  for (const [index, zone] of zoneByFace)
    snapshot.rooms.push({
      zoneId: zone.id,
      polygon: zone.polygon,
      holes: zone.holes ?? [],
      clear: clears[index]!.clear,
      spans: faces[index]!.spans,
    })
  for (const zone of stacked) {
    yield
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
      spans: [],
      boundaryWallIds: [],
      boundarySeparatorIds: [],
    })
    clears.push({
      clear,
      box: ringBox(clear.outer),
      area: clear.outer.length >= 3 ? area([clear]) : 0,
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
    walls: new Map(sidedWalls.map((wall) => [wall.id, wall])),
    wallFootprints,
    miters,
  }
  // An open room where a person did anything keeps its floor and its ceiling as they are, until walls
  // close it again. One nobody touched has neither.
  const openRooms = new Map<string, ZoneNode>(
    [
      ...opened.flatMap(({ id }) =>
        preferred.has(id) || deleted.has(id) ? [] : [next.get(id) as ZoneNode],
      ),
      ...leftOpen.map(({ zone }) => zone),
    ].map((zone) => [zone.id, zone]),
  )
  const floorOpenings = openRooms.size
    ? openingsForSurface(nodes, levelId, 'floor', openingIndex)
    : []
  const openFloors = openRooms.size
    ? children.flatMap((node) => {
        if (!isNativeSlab(node) || !(node.boundary === 'auto' || node.autoFromWalls)) return []
        if (!node.plateRole || node.support === 'open') return []
        const ids = [
          ...new Set(
            (node.zoneIds ?? []).flatMap((id) => [
              retiredTo.get(id) ?? id,
              ...leftOpen.flatMap(({ zone, of }) => (of === id ? [zone.id] : [])),
            ]),
          ),
        ]
        const open = ids.flatMap((id) => openRooms.get(id) ?? [])
        const rooms = open.filter((zone) => zone.hasFloor !== false)
        if (!rooms.length) return []
        const closed = ids.filter((id) => !openRooms.has(id) && (next.has(id) || !!nodes[id]))
        const plate = withOpenings(node, floorOpenings)
        return [{ plate, rooms, closed, whole: rooms.length === ids.length }]
      })
    : []
  const wholeFloors = openFloors.filter(({ whole }) => whole)
  const immutableNodes = hasImmutableNodeBase(nodes)
  const floorPlan = buildFloorPlates({
    held: new Set(wholeFloors.map(({ plate }) => plate.id)),
    levelId,
    rooms: snapshot.rooms.map((room) => ({
      ...room,
      id: room.zoneId,
      context,
      zone: (next.get(room.zoneId) ?? nodes[room.zoneId]) as ZoneNode,
    })),
    slabs: children
      .filter((node): node is SlabNode => isNativeSlab(node))
      .map((slab) => parseSlabCached(slab, immutableNodes)),
    previewCache: floorPreviewCache,
    mintId: (ids, component, role) => floorPlateId(levelId, role ?? 'base', ids, component),
    retiredZones: retiredTo,
    nodes,
    openingIndex,
  })
  for (const [index, room] of zoneByFace) {
    yield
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
  const heldFloors: SlabNode[] = []
  if (openFloors.length) {
    const laid = floorPlan.plates.map(outlineOf)
    const ids = new Set<string>([
      ...floorPlan.plates.map((plate) => plate.id),
      ...floorPlan.retired.map((plate) => plate.id),
    ])
    const roomsUnder = (part: Polygon, rooms: readonly ZoneNode[]) =>
      rooms.filter((room) => area(intersection(part, footprint(room))) > 0.01)
    /**
     * The parts of a floor that lie in an open room. The first of one that is held whole keeps its
     * id. What lies under a wall alone goes.
     */
    const hold = (plate: SlabNode, parts: Polygon[], rooms: readonly ZoneNode[], own: boolean) => {
      let keeps = own
      for (const part of parts) {
        const under = roomsUnder(part, rooms)
        if (!under.length) continue
        const zoneIds = under.map((room) => room.id).sort()
        let id: SlabNode['id'] = plate.id
        if (keeps) {
          deleted.delete(id)
          keeps = false
        } else
          for (let i = 0; ids.has(id) || id === plate.id; i += 1)
            id = floorPlateId(levelId, 'held', zoneIds, i)
        ids.add(id)
        const held = partOf(plate, part)
        const same = held === plate && equal(zoneIds, plate.zoneIds)
        heldFloors.push(same ? plate : { ...held, id, zoneIds })
      }
    }
    for (const { plate, rooms } of wholeFloors) hold(plate, leftOf(plate, laid), rooms, true)
    // Of a floor it shares with rooms that stay, an open room keeps its own part.
    for (const { plate, rooms, closed, whole } of openFloors) {
      if (whole) continue
      const others = closed.flatMap((id) => {
        // Of a room that has a new shape it leaves what that does not take.
        const zone = leftOpen.some(({ of }) => (retiredTo.get(of) ?? of) === id)
          ? next.get(id)
          : nodes[id]
        return zone?.type === 'zone' ? [footprint(zone as ZoneNode)] : []
      })
      const own = rooms.map(footprint)
      const place = openPlace(rooms, nodes)
      const parts = leftOf(plate, [...laid, ...others])
        .flatMap((part) => parted(part, place).inside)
        .filter((part) => area(intersection(part, own)) > 0.01)
      hold(plate, parts, rooms, false)
    }
    for (const plate of heldFloors) if (plate !== nodes[plate.id]) put(plate)
  }
  const usedCeilings = new Set<string>()
  const partsByFace = new Map<number, CeilingNode[]>()
  const ceilingsByZoneId = new Map<string, CeilingNode[]>()
  for (const ceiling of ceilings) {
    yield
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
  const allZoneIds = new Set<string>(allZones.map((zone) => zone.id))
  const obstacles = previousNodes
    ? [
        ...ceilingOpeningBoxes.values(),
        ...allCeilings
          .filter((ceiling) => ceiling.boundary !== 'auto' || !allZoneIds.has(ceiling.zoneId ?? ''))
          .map((ceiling) => ringBox(ceiling.polygon)),
      ]
    : []
  const kept = new Set<string>()
  /** A ceiling that stands above its storey is not cut off by the walls that end below it. */
  const aboveStorey = (ceiling: CeilingNode | undefined, polygon: Ring) =>
    !!ceiling &&
    (ceilingRoomTop(ceiling, nodes) ?? ceiling.height ?? 0) > getStoredLevelHeight(level) + 1e-6 &&
    resolveCeilingHeight({ ...ceiling, polygon }, nodes as Record<AnyNodeId, AnyNode>) >
      getStoredLevelHeight(level) + 1e-6
  const places: { index: number; room: ZoneNode; source?: ZoneNode; clear: Polygon }[] = []
  for (const [index, zone] of zoneByFace) {
    yield
    if (
      previousNodes &&
      untouched.has(faces[index]!.key) &&
      keepsCeiling({
        zone,
        face: faces[index]!,
        nodes,
        previousNodes,
        aboveStorey,
        linked: ceilingsByZoneId.get(zone.id) ?? [],
        obstacles,
        wallFootprints,
      })
    ) {
      kept.add(zone.id)
      for (const ceiling of ceilingsByZoneId.get(zone.id) ?? []) usedCeilings.add(ceiling.id)
      continue
    }
    if (
      zone.hasCeiling === false ||
      (zone.floor?.support === 'open' &&
        (zone.hasFloor === false ||
          mezzanineCeiling(
            nodes,
            zone,
            resolvedFootprintPlane(nodes, zone, getStoredLevelHeight(level)),
          ) -
            (zone.floor.elevation ?? 0.05) <
            2))
    )
      continue
    places.push({ index, room: zone, source: sourceByFace.get(index), clear: clears[index]!.clear })
  }
  const coverOf = (ceiling: CeilingNode, index: number) => {
    const { clear, box: clearBox, area: clearArea } = clears[index]!
    // An opening is cut in a ceiling that is there.
    const place = {
      outer: ceiling.polygon,
      holes: ceiling.holes.filter((_, i) => !ceiling.holeMetadata[i]?.openingId),
    }
    if (!(clearArea > 0) || !boxesOverlap(ceilingBox(ceiling), clearBox)) return 0
    if (
      immutableRecord &&
      Object.isFrozen(ceiling) &&
      isFrozenPolygonGeometry(ceiling.polygon, ceiling.holes)
    ) {
      let byClear = ceilingClearOverlapCache.get(ceiling)
      let overlap = byClear?.get(clear)
      if (overlap === undefined) {
        overlap = area(intersection(place, clear))
        if (!byClear) {
          byClear = new WeakMap()
          ceilingClearOverlapCache.set(ceiling, byClear)
        }
        byClear.set(clear, overlap)
      }
      return overlap / clearArea
    }
    return area(intersection(place, clear)) / clearArea
  }
  const ceilingOf = ceilingsOfRooms(places, ceilings, {
    rooms: allZoneIds,
    joined: retiredTo,
    cover: (ceiling, { index }) => coverOf(ceiling, index),
  })
  for (const { index, room: zone } of places) {
    yield
    const face = faces[index]!
    const { own, pieceOf } = ceilingOf.get(index)!
    if (
      !allZoneIds.has(own?.zoneId ?? '') &&
      allCeilings.some(
        (ceiling) =>
          ceiling.boundary !== 'auto' && coverOf(ceiling, index) >= ORPHAN_MERGE_COVERAGE_THRESHOLD,
      )
    )
      continue
    const surface = ceilingSurface(
      face,
      aboveStorey(own ?? pieceOf, face.polygon.outer),
      levelId,
      nodes,
      wallFootprints,
    )
    if (surface[0]!.outer.length < 3) continue
    const ceiling = own ?? newCeiling(levelId, mintId('ceiling'), zone, pieceOf, nodes)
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
        openingRings(ceiling, opening, nodes).flatMap((ring) =>
          intersection(ring, surface).map((part) => ({ opening, part })),
        ),
      )
    const parts = (
      authored.length ? difference(base, union(authored.map(({ part }) => part))) : base
    )
      .filter((part) => area([part]) > 1e-6)
      .sort((a, b) => area([b]) - area([a]))
    const components = parts.map((part, componentIndex) => {
      // Each part keeps the ceiling that already covers it, so a reload never swaps ids.
      const over = [
        ...new Set([ceiling, ...ceilings.filter((candidate) => candidate.zoneId === zone.id)]),
      ]
        .map((candidate) => ({ candidate, overlap: iou(outlineOf(candidate), part) }))
        .filter(({ overlap }) => overlap > 0)
        .sort((a, b) => b.overlap - a.overlap || a.candidate.id.localeCompare(b.candidate.id))
        .map(({ candidate }) => candidate)
      const reused =
        over.find((candidate) => !usedCeilings.has(candidate.id)) ??
        (componentIndex === 0 ? ceiling : undefined)
      const component: CeilingNode = {
        // Its own settings, or those of the one it is a new piece of.
        ...(reused ?? over[0] ?? ceiling),
        id: (reused?.id ?? mintId('ceiling')) as CeilingNode['id'],
        parentId: levelId,
        zoneId: zone.id,
        boundary: 'auto' as const,
        autoFromWalls: true,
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
        if (!opening.legacyCeilingCuts?.[component.id]) continue
        for (const hole of openingRings(component, opening, nodes)) {
          if (component.holes.some((ring) => equal(ring, hole))) continue
          if (!(area(intersection(hole, part.outer)) > 1e-3)) continue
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
      partsByFace.set(index, components)
    }
  }
  // What a person did to a ceiling stays where its room was, but for the place other rooms took.
  if (openRooms.size) {
    const hung = [...usedCeilings].map((id) =>
      outlineOf((next.get(id) ?? nodes[id]) as CeilingNode),
    )
    for (const { zone, of } of leftOpen) {
      if (zone.hasCeiling === false) continue
      for (const ceiling of ceilings) {
        if (ceiling.zoneId !== of) continue
        const parts = intersection(leftOf(ceiling, hung), footprint(zone)).filter(
          (part) => area([part]) > 0.01,
        )
        for (const part of parts) {
          const id = mintId('ceiling') as CeilingNode['id']
          usedCeilings.add(id)
          put({ ...partOf(ceiling, part), id, zoneId: zone.id, children: [] })
          hung.push(part)
        }
      }
    }
    for (const was of ceilings) {
      const room = openRooms.get(was.zoneId ?? '')
      if (!room || room.hasCeiling === false || usedCeilings.has(was.id)) continue
      const ceiling = withOpenings(was, ceilingOpenings)
      const parts = leftOf(ceiling, hung).filter(
        (part) => area(intersection(part, footprint(room))) > 0.01,
      )
      if (parts[0]?.outer === ceiling.polygon) {
        usedCeilings.add(ceiling.id)
        if (ceiling !== was) put(ceiling)
        continue
      }
      for (const [i, part] of parts.entries()) {
        const id = i ? (mintId('ceiling') as CeilingNode['id']) : ceiling.id
        usedCeilings.add(id)
        put({ ...partOf(ceiling, part), id, ...(i && { children: [] }) })
      }
    }
  }
  // An open room is as large as the floor and ceiling it has.
  for (const [id, zone] of openRooms) {
    const floors = heldFloors.filter(({ zoneIds }) => (zoneIds as string[]).includes(id))
    const hung = [...usedCeilings].flatMap((key) => {
      const ceiling = (next.get(key) ?? nodes[key]) as CeilingNode
      return ceiling.zoneId === id ? [ceiling] : []
    })
    const covered = intersection(union([...floors, ...hung].map(outlineOf)), footprint(zone)).sort(
      (a, b) => area([b]) - area([a]) || comparePlaces(a.outer, b.outer),
    )
    const surfaces = workedOf.get(id) ?? []
    const isWorked = (part: Polygon) =>
      [...floors, ...hung].some((surface) =>
        intersection(outlineOf(surface), part).some(
          (place) =>
            area([place]) > 0.01 &&
            isWorkedOn(
              place,
              zone,
              surfaces.filter(({ type }) => type === surface.type),
              standing,
            ),
        ),
      )
    const places = covered.filter((part, i) => i === 0 || area([part]) > 0.01)
    // It stays where a person did something to it, or as its largest part for what they said of it.
    const kept = places.filter(isWorked)
    if (!kept.length && isAuthoredRoom(zone, [])) kept.push(...places.slice(0, 1))
    const [outline, ...apart] = kept
    for (const surface of [...floors, ...hung]) {
      if (area(intersection(outlineOf(surface), kept)) > 0.01) continue
      if (surface.type === 'ceiling') usedCeilings.delete(surface.id)
      else {
        const zoneIds = surface.zoneIds!.filter((of) => of !== id)
        const at = heldFloors.indexOf(surface)
        if (zoneIds.length) {
          heldFloors[at] = { ...surface, zoneIds }
          put(heldFloors[at])
          continue
        }
        heldFloors.splice(at, 1)
      }
      next.delete(surface.id)
      if (nodes[surface.id]) deleted.add(surface.id)
    }
    if (!outline) {
      if (!leftOpen.some((part) => part.zone.id === id)) continue
      next.delete(id)
      events.splice(
        events.findIndex(({ zoneId }) => zoneId === id),
        1,
      )
      continue
    }
    if (area([footprint(zone)]) - area([outline]) < 1e-3) continue
    reshape(id, outline)
    if (!apart.length) continue
    // Where they lie apart from each other each has a room of its own.
    const parts = [{ id: zone.id, part: outline }]
    for (const part of apart) {
      const own = openPart(zone, part)
      workedOf.set(own.id, surfaces)
      unpaint(id, [part])
      leftOpen.push({ zone: own, of: id })
      openRooms.set(own.id, own)
      parts.push({ id: own.id, part })
    }
    const on = (surface: SlabNode | CeilingNode) =>
      parts
        .map((one) => ({ ...one, share: area(intersection(outlineOf(surface), one.part)) }))
        .filter(({ share }) => share > 0.01)
        .sort((a, b) => b.share - a.share)
        .map((one) => one.id)
    for (const [i, floor] of heldFloors.entries()) {
      if (!floors.includes(floor)) continue
      const others = floor.zoneIds!.filter((of) => of !== id)
      const under = on(floor)
      const zoneIds = [...others, ...(under.length ? under : [zone.id])].sort()
      heldFloors[i] = { ...floor, zoneIds }
      put(heldFloors[i])
    }
    for (const ceiling of hung)
      if (usedCeilings.has(ceiling.id)) put({ ...ceiling, zoneId: on(ceiling)[0] ?? zone.id })
    // It comes again, after the new ones, with what is still its own.
    openRooms.delete(id)
    openRooms.set(id, next.get(id) as ZoneNode)
  }
  // What is painted and lies in more than one piece now has a record for each, all by ids of their own.
  const records = { floor: new Set<string>(), ceiling: new Set<string>() }
  const ownIds = (regions: SurfacePaintRegion[], ids: Set<string>) =>
    regions.map((region) => {
      let { id } = region
      for (let count = 2; ids.has(id); count += 1) id = `${region.id}_${count}`
      ids.add(id)
      return id === region.id ? region : { ...region, id }
    })
  const survivingZones = new Map(
    [...allZones, ...next.values()].flatMap((node) =>
      node?.type === 'zone' && !deleted.has(node.id) ? [[node.id, node]] : [],
    ),
  )
  for (const zone of survivingZones.values()) {
    const { id } = zone
    for (const side of ['floor', 'ceiling'] as const) {
      const { regions } = zone[side] ?? {}
      if (!regions?.length) continue
      const own = ownIds(regions, records[side])
      if (own.some((region, i) => region !== regions[i]))
        put({ ...(next.get(id) ?? zone), [side]: { ...zone[side], regions: own } } as ZoneNode)
    }
  }
  // An opening cut in a ceiling is one in whatever ceiling is there now.
  for (const ceiling of ceilings) {
    yield
    if (ceiling.zoneId && kept.has(ceiling.zoneId)) continue
    if (!ceiling.holes.length) continue
    for (const [index, components] of partsByFace) {
      const unchangedFace = components.find(
        (target) =>
          target.id === ceiling.id &&
          equal(target.polygon, ceiling.polygon) &&
          equal(
            target.holes.filter((_, i) => target.holeMetadata[i]?.source === 'room'),
            ceiling.holes.filter((_, i) => ceiling.holeMetadata[i]?.source === 'room'),
          ),
      )
      if (!unchangedFace && !boxesOverlap(ceilingBox(ceiling), faces[index]!.box)) continue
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
          : intersection(
              hole,
              components.length > 1
                ? components.map(({ polygon }) => ({ outer: polygon, holes: [] }))
                : clears[index]!.clear,
            )) {
          const host = unchangedFace
            ? { component: unchangedFace, overlap: 1 }
            : components
                .map((component) => ({
                  component,
                  overlap: area(intersection(part.outer, component.polygon)),
                }))
                .sort((a, b) => b.overlap - a.overlap)[0]
          // The edge of a hole in the ceiling beside it is no hole in this one.
          if (!host || host.overlap <= (host.component.id === ceiling.id ? 1e-6 : 1e-3)) continue
          const { holes, holeMetadata } = host.component
          const size = area([{ outer: part.outer, holes: [] }])
          // Two ceilings may each have a copy of one hole; it is written as the one that stays has it.
          const twin = holes.findIndex(
            (ring, i) =>
              equal(holeMetadata[i], metadata) &&
              (equal(ring, part.outer) || area(intersection(ring, part.outer)) > size - 1e-3),
          )
          if (twin >= 0) {
            const same = Math.abs(area([{ outer: holes[twin]!, holes: [] }]) - size) < 1e-3
            if (same && host.component.id === ceiling.id) holes[twin] = part.outer
            continue
          }
          host.component.holes.push(part.outer)
          host.component.holeMetadata.push(metadata)
        }
      }
    }
  }
  for (const ceiling of ceilings) if (!usedCeilings.has(ceiling.id)) deleted.add(ceiling.id)
  // Everything on a floor or under a ceiling goes to the one that is at its place now.
  const surfaces = [...new Set([...children.map(({ id }) => id), ...next.keys()])].flatMap((id) => {
    const node = next.get(id) ?? nodes[id]
    return (node?.type === 'ceiling' || isNativeSlab(node)) && !deleted.has(node.id) ? [node] : []
  })
  const gone = new Map(floorPlan.remap)
  for (const { id } of heldFloors) gone.delete(id)
  for (const ceiling of ceilings) {
    if (usedCeilings.has(ceiling.id)) continue
    const room = retiredTo.get(ceiling.zoneId ?? '') ?? ceiling.zoneId
    gone.set(
      ceiling.id,
      heirOf(ceiling, surfaces, (other) => other.type === 'ceiling' && other.zoneId === room),
    )
  }
  const moved = objectsAfter({
    objects: gone.size
      ? surfaceUsers(nodes, objects, [...gone.keys(), ...surfaces.map((s) => s.id)])
      : objects,
    nodes,
    surfaces,
    gone,
    levelId,
  })
  for (const [id, change] of moved)
    if (!deleted.has(id as AnyNodeId))
      put({ ...(next.get(id) ?? nodes[id]!), ...change } as AnyNode)
  const parentOf = (id: string) => (next.get(id) ?? nodes[id])?.parentId
  const arrived = new Map<string, string[]>()
  for (const [id, { parentId }] of moved)
    if (parentId) arrived.set(parentId, [...(arrived.get(parentId) ?? []), id])
  for (const surface of surfaces) {
    if (surface.type !== 'ceiling') continue
    const before = nodes[surface.id]
    const own = before?.type === 'ceiling' ? before.children : []
    const stay = own.filter((id) => parentOf(id) === surface.id)
    const come = arrived.get(surface.id) ?? []
    if (!next.has(surface.id) && !come.length && stay.length === own.length) continue
    // What hung there keeps its order: another person's edit counts on it.
    const added = come.filter((id) => !(stay as string[]).includes(id)).sort()
    put({ ...surface, children: [...stay, ...added] } as AnyNode)
  }
  // A covered porch's posts and beam (`lib/porch-framing-sync`).
  const porchFraming = reconcilePorchFraming({
    levelId,
    nodes,
    previousNodes,
    zones: [...survivingZones.values()].map((zone) => (next.get(zone.id) ?? zone) as ZoneNode),
    plates: floorPlan.plates,
    current: (id) => next.get(id) ?? nodes[id],
    mintId,
  })
  for (const node of porchFraming.put) put(node)
  for (const id of porchFraming.delete) deleted.add(id)
  for (const node of units) {
    yield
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
    yield
    if (node.parentId) parentIds.add(node.parentId)
    if (nodes[id]?.parentId) parentIds.add(nodes[id]!.parentId!)
  }
  const childrenByParent = new Map<string, string[]>()
  for (const node of all.values()) {
    yield
    if (!node.parentId || !parentIds.has(node.parentId)) continue
    const list = childrenByParent.get(node.parentId)
    if (list) list.push(node.id)
    else childrenByParent.set(node.parentId, [node.id])
  }
  for (const parentId of parentIds) {
    yield
    const parent = all.get(parentId) ?? nodes[parentId]
    if (!(parent && 'children' in parent && Array.isArray(parent.children))) continue
    const childIds = parent.children.filter(
      (id) => !deleted.has(id as AnyNodeId) && (all.get(id) ?? nodes[id])?.parentId === parentId,
    )
    const childIdSet = new Set<string>(childIds)
    const added = (childrenByParent.get(parentId) ?? []).filter((id) => !childIdSet.has(id))
    if (!added.length && childIds.length === parent.children.length) continue
    // A replay may carry a freshly inferred room but leave its plates and
    // ceiling to the kernel. Order the entire generated group together,
    // keeping the prior sibling order and any authored insertions intact.
    const kept =
      added.length && previousNodes
        ? childIds.filter((id) => {
            const child = all.get(id)
            if (!child || !('autoFromWalls' in child) || !child.autoFromWalls || previousNodes[id])
              return true
            added.push(id)
            return false
          })
        : childIds
    put({ ...parent, children: [...kept, ...added.sort()] } as AnyNode)
  }
  const patches: NodePatch[] = []
  for (const [id, made] of [...next].sort(([a], [b]) => compareIds(a, b))) {
    yield
    if (deleted.has(id as AnyNodeId)) continue
    const before = nodes[id]
    const node = withOutlineBefore(made, before)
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
  return {
    patches,
    snapshot,
    events,
    metrics: {
      levelId,
      totalRooms: extracted.length,
      retainedRooms: kept.size,
      recomputedRooms: Math.max(0, extracted.length - kept.size),
    },
  }
}
