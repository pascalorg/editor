import {
  type AnyNode,
  area,
  type BoundaryNode,
  type BoundarySpan,
  changedNodeKeys,
  containsPoint,
  createRoomTopologyIndex,
  getWallArcData,
  getWallFaceOffsets,
  isNativeSlab,
  isNativeWall,
  levelBoundaries,
  type MultiPolygon,
  queryNodes,
  roomClearPolygon,
  type TopologyRoom,
  type WallNode,
  type ZoneNode,
} from '@pascal-app/core'
import type { SelectionModifierKeys } from './selection-modifiers'
import { polygonMatchesZoneFootprint } from './zone-content'

export type RoomKey = { levelId: string; zoneId: string }

export function sameRoom(a: RoomKey | null, b: RoomKey | null): boolean {
  return a === b || (!!a && !!b && a.levelId === b.levelId && a.zoneId === b.zoneId)
}

export function shouldSelectRoom(
  selected: RoomKey | null,
  hit: RoomKey | null,
  modifiers: SelectionModifierKeys,
): boolean {
  return (
    !!hit &&
    !sameRoom(selected, hit) &&
    !(modifiers.alt || modifiers.shift || modifiers.ctrl || modifiers.meta)
  )
}

export type RoomSelectionGeometry = TopologyRoom & {
  key: RoomKey
  boundaryWallIds: string[]
  clearPolygon: ReturnType<typeof roomClearPolygon>
  area: number
  hitPolygon: MultiPolygon
  /** A stacked open-below room (`floor.support: 'open'`) inside its host room. */
  mezzanine: { hostZoneId: string } | null
}

export type RoomSelectionRecord = RoomSelectionGeometry & {
  geometry: RoomSelectionGeometry
  name: string
  zoneId: string
  slabId: string | null
  slabName: string | null
  ceilingId: string | null
  ceilingName: string | null
}

type Nodes = Record<string, AnyNode>

function describeRoomGeometry(
  levelId: string,
  room: TopologyRoom,
  zone: ZoneNode,
): RoomSelectionGeometry {
  const clearPolygon = roomClearPolygon(room)
  return {
    ...room,
    key: { levelId, zoneId: zone.id },
    boundaryWallIds: [
      ...new Set(room.spans.filter((span) => span.kind === 'wall').map((span) => span.boundaryId)),
    ],
    clearPolygon,
    area: area([{ outer: zone.polygon, holes: zone.holes }]),
    hitPolygon: [{ outer: room.polygon, holes: room.holes }],
    mezzanine: null,
  }
}

export function isMezzanineZone(node: AnyNode | undefined): node is ZoneNode {
  return node?.type === 'zone' && node.floor?.support === 'open'
}

/**
 * A mezzanine as a selectable room. It has no walls of its own: its outline is
 * the zone's polygon, its floor the zone's own plate, and it bounds nothing.
 */
function describeMezzanineGeometry(
  levelId: string,
  zone: ZoneNode,
  context: TopologyRoom['context'],
): RoomSelectionGeometry {
  const polygon = zone.polygon.map(([x, z]) => [x, z] as [number, number])
  const holes = (zone.holes ?? []).map((ring) => ring.map(([x, z]) => [x, z] as [number, number]))
  const outline = [{ outer: polygon, holes }]
  return {
    id: `mezzanine:${zone.id}`,
    polygon,
    holes,
    spans: [],
    context,
    key: { levelId, zoneId: zone.id },
    boundaryWallIds: [],
    clearPolygon: outline,
    area: area(outline),
    hitPolygon: outline,
    mezzanine: { hostZoneId: zone.hostZoneId ?? '' },
  }
}

const NO_WALLS: TopologyRoom['context'] = {
  revision: -1,
  walls: new Map(),
  wallFootprints: new Map(),
}

/**
 * A zone that bounds no room (a drawn area), outlined the way a room is: its
 * polygon as the floor, no walls of its own.
 */
export function describeZoneOutline(levelId: string, zone: ZoneNode): RoomSelectionRecord {
  const geometry: RoomSelectionGeometry = {
    ...describeMezzanineGeometry(levelId, zone, NO_WALLS),
    id: `zone:${zone.id}`,
    mezzanine: null,
  }
  return {
    ...geometry,
    geometry,
    name: zone.name || 'Zone',
    zoneId: zone.id,
    slabId: null,
    slabName: null,
    ceilingId: null,
    ceilingName: null,
  }
}

/** What a slab, ceiling or zone is to a room: its floor, its ceiling, its zone, or nothing. */
function candidateRole(
  geometry: RoomSelectionGeometry,
  node: AnyNode,
): 'slab' | 'ceiling' | 'zone' | null {
  const { zoneId } = geometry.key
  if (node.type === 'zone') return node.id === zoneId ? 'zone' : null
  if (node.type === 'ceiling') return node.zoneId === zoneId ? 'ceiling' : null
  if (!isNativeSlab(node)) return null
  if (geometry.mezzanine)
    return node.support === 'open' && node.zoneIds?.includes(zoneId) ? 'slab' : null
  return node.support !== 'open' &&
    node.autoFromWalls &&
    (polygonMatchesZoneFootprint(node.polygon, geometry.polygon) ||
      geometry.clearPolygon.some(({ outer }) => polygonMatchesZoneFootprint(node.polygon, outer)))
    ? 'slab'
    : null
}

function describeRoom(
  geometry: RoomSelectionGeometry,
  candidates: readonly AnyNode[],
): RoomSelectionRecord {
  const slab = candidates.find((node) => candidateRole(geometry, node) === 'slab')
  const ceiling = candidates.find((node) => candidateRole(geometry, node) === 'ceiling')
  const zone = candidates.find(
    (node): node is ZoneNode => candidateRole(geometry, node) === 'zone',
  )!
  return {
    ...geometry,
    geometry,
    name: zone.name || 'Room',
    area: area([{ outer: zone.polygon, holes: zone.holes }]),
    zoneId: zone.id,
    slabId: slab?.id ?? null,
    slabName: slab ? slab.name || 'Slab' : null,
    ceilingId: ceiling?.id ?? null,
    ceilingName: ceiling ? ceiling.name || 'Ceiling' : null,
  }
}

type Point = readonly [number, number]

function sameRing(a: readonly Point[], b: readonly Point[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const p = a[i]!
    const q = b[i]!
    if (p[0] !== q[0] || p[1] !== q[1]) return false
  }
  return true
}

function sameRings(a: readonly (readonly Point[])[], b: readonly (readonly Point[])[]): boolean {
  return a === b || (a.length === b.length && a.every((ring, i) => sameRing(ring, b[i]!)))
}

function sameZoneOutline(a: ZoneNode, b: ZoneNode): boolean {
  return a === b || (sameRing(a.polygon, b.polygon) && sameRings(a.holes ?? [], b.holes ?? []))
}

/** The fields of a slab, ceiling or zone that rooms are matched and described from. */
function candidateSignature(node: AnyNode): string {
  if (node.type === 'zone')
    return JSON.stringify([
      node.name,
      node.polygon,
      node.holes,
      node.spaceRole,
      node.enclosureStatus,
      node.floor?.support,
      node.boundaryWallIds,
      node.boundarySeparatorIds,
      node.seed,
      node.hostZoneId,
    ])
  if (isNativeSlab(node))
    return JSON.stringify([node.name, node.polygon, node.support, node.autoFromWalls, node.zoneIds])
  if (node.type === 'ceiling') return JSON.stringify([node.name, node.zoneId])
  return ''
}

/** The same candidate for room matching and description (an undo replay mints equal copies). */
function sameCandidate(a: AnyNode, b: AnyNode): boolean {
  return (
    a === b ||
    (a.type === b.type &&
      a.parentId === b.parentId &&
      candidateSignature(a) === candidateSignature(b))
  )
}

/**
 * Two detected rooms describe the same room: same outline, same boundary spans,
 * and the same walls along them (shape and mitred footprint), so their clear
 * floor and area are the same.
 */
function sameTopologyRoom(a: TopologyRoom, b: TopologyRoom): boolean {
  if (a === b) return true
  if (a.id !== b.id || !sameRing(a.polygon, b.polygon) || !sameRings(a.holes, b.holes)) return false
  if (a.spans.length !== b.spans.length) return false
  for (let i = 0; i < a.spans.length; i++) {
    const x = a.spans[i]!
    const y = b.spans[i]!
    if (
      x.roomId !== y.roomId ||
      x.boundaryId !== y.boundaryId ||
      x.kind !== y.kind ||
      x.face !== y.face ||
      x.t0 !== y.t0 ||
      x.t1 !== y.t1
    )
      return false
    if (x.kind !== 'wall') continue
    const wallA = a.context.walls.get(x.boundaryId)
    const wallB = b.context.walls.get(x.boundaryId)
    if (wallA ? !sameBoundary(wallA, wallB) : wallB) return false
    const footprintA = a.context.wallFootprints.get(x.boundaryId)
    const footprintB = b.context.wallFootprints.get(x.boundaryId)
    if (footprintA ? !footprintB || !sameRing(footprintA, footprintB) : footprintB) return false
  }
  return true
}

type RoomHitIndex = Pick<
  ReturnType<typeof createRoomTopologyIndex>,
  'roomAtPoint' | 'roomForWallHit' | 'spansForWall'
> & {
  /** The selectable room a zone is (a mezzanine's own plate or ceiling points at it). */
  roomForZone?: (levelId: string, zoneId: string) => TopologyRoom | null
}
const wallFrames = new WeakMap<WallNode, ReturnType<typeof wallHitFrame>>()

function wallHitFrame(wall: WallNode) {
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dz)
  const offsets = getWallFaceOffsets(wall)
  return {
    dx,
    dz,
    lengthSq: length * length,
    nx: -dz / length,
    nz: dx / length,
    arc: getWallArcData(wall),
    center: (offsets.a + offsets.b) / 2,
  }
}

export function resolveRoomHit<T extends RoomHitIndex>(
  index: T,
  levelId: string,
  node: AnyNode | null,
  point: [number, number],
  view?: '2d' | '3d',
): ReturnType<T['roomAtPoint']>
export function resolveRoomHit(
  index: RoomHitIndex,
  levelId: string,
  node: AnyNode | null,
  point: [number, number],
  view: '2d' | '3d' = '2d',
): TopologyRoom | null {
  // A mezzanine's plate (railing included) and ceiling name their own room; the
  // host floor under it and every other surface resolve by the point, which
  // never lands in a mezzanine.
  if (isNativeSlab(node) && node.support === 'open')
    return index.roomForZone?.(levelId, node.zoneIds?.[0] ?? '') ?? null
  if (node?.type === 'ceiling' && node.zoneId) {
    const own = index.roomForZone?.(levelId, node.zoneId)
    if (own) return own
  }
  if (!node || isNativeSlab(node) || node.type === 'ceiling')
    return index.roomAtPoint(levelId, point)
  if (!isNativeWall(node)) return null
  let frame = wallFrames.get(node)
  if (!frame) {
    frame = wallHitFrame(node)
    wallFrames.set(node, frame)
  }
  const { dx, dz, lengthSq, arc } = frame
  if (!lengthSq) return null
  const station = Math.max(
    0,
    Math.min(1, ((point[0] - node.start[0]) * dx + (point[1] - node.start[1]) * dz) / lengthSq),
  )
  let x = node.start[0] + station * dx
  let z = node.start[1] + station * dz
  let nx = frame.nx
  let nz = frame.nz
  if (arc) {
    const angle = Math.atan2(point[1] - arc.center.y, point[0] - arc.center.x)
    const delta = Math.atan2(Math.sin(angle - arc.startAngle), Math.cos(angle - arc.startAngle))
    const t = Math.max(0, Math.min(1, delta / arc.delta))
    const theta = arc.startAngle + arc.delta * t
    const cos = Math.cos(theta)
    const sin = Math.sin(theta)
    x = arc.center.x + cos * arc.radius
    z = arc.center.y + sin * arc.radius
    nx = -cos * arc.direction
    nz = -sin * arc.direction
  }
  const localZ = (point[0] - x) * nx + (point[1] - z) * nz
  // Justified bodies can lie entirely on one side of the reference line.
  const center = view === '3d' ? frame.center : 0
  const face = localZ >= center ? 'a' : 'b'
  // Room first: a face with no room behind it (the exterior) still resolves
  // to the room on the other face, or to the wall's only room; only walls
  // bounding no room reach the wall itself.
  return (
    index.roomForWallHit(levelId, node.id, face, station) ??
    index.roomForWallHit(levelId, node.id, face === 'a' ? 'b' : 'a', station) ??
    soleWallRoom(index, levelId, node.id)
  )
}

function soleWallRoom(index: RoomHitIndex, levelId: string, wallId: string) {
  let sole: BoundarySpan | null = null
  for (const span of index.spansForWall(levelId, wallId)) {
    if (sole && sole.roomId !== span.roomId) return null
    sole ??= span
  }
  return sole && index.roomForWallHit(levelId, wallId, sole.face, (sole.t0 + sole.t1) / 2)
}

function isBoundary(node: AnyNode): node is BoundaryNode {
  return isNativeWall(node) || node.type === 'separator'
}

function sameBoundary(a: BoundaryNode, b: AnyNode | undefined) {
  return (
    !!b &&
    isBoundary(b) &&
    a.type === b.type &&
    a.parentId === b.parentId &&
    a.start[0] === b.start[0] &&
    a.start[1] === b.start[1] &&
    a.end[0] === b.end[0] &&
    a.end[1] === b.end[1] &&
    (a.type === 'separator' ||
      (isNativeWall(b) &&
        a.curveOffset === b.curveOffset &&
        a.thickness === b.thickness &&
        a.justification === b.justification))
  )
}

export class RoomSelectionIndex {
  readonly topology = createRoomTopologyIndex()
  private nodes: Nodes | null = null
  private records: RoomSelectionRecord[] = []
  private geometry: RoomSelectionGeometry[] = []
  private candidates: AnyNode[] = []
  private revision = -1
  private readonly roomsById = new Map<string, RoomSelectionGeometry>()
  /** The detected room and zone each geometry was described from. */
  private readonly sources = new WeakMap<
    RoomSelectionGeometry,
    { room: TopologyRoom; zone: ZoneNode }
  >()

  roomAtPoint(_levelId: string, point: [number, number]): RoomSelectionGeometry | null {
    for (const room of this.geometry)
      if (!room.mezzanine && containsPoint(room.hitPolygon, point)) return room
    return null
  }

  roomForZone(_levelId: string, zoneId: string): RoomSelectionGeometry | null {
    return this.geometry.find((room) => room.key.zoneId === zoneId) ?? null
  }

  roomForWallHit(
    levelId: string,
    wallId: string,
    face: 'a' | 'b',
    t: number,
  ): RoomSelectionGeometry | null {
    const spans = this.topology.getLevelTopology(levelId)?.spansByBoundary.get(wallId)
    if (!spans) return null
    for (const span of spans) {
      if (span.face === face && t >= span.t0 && (t < span.t1 || (t === 1 && span.t1 === 1)))
        return this.roomsById.get(span.roomId) ?? null
    }
    return null
  }

  spansForWall(levelId: string, wallId: string) {
    return this.topology.spansForWall(levelId, wallId)
  }

  constructor(readonly levelId: string) {}

  update(nodes: Nodes): RoomSelectionRecord[] {
    if (nodes === this.nodes) return this.records
    if (!this.nodes) this.topology.rebuildLevel(this.levelId, nodes)
    else {
      const changed = new Set<string>()
      for (const id of changedNodeKeys(this.nodes, nodes)) {
        const prev = this.nodes[id]
        const next = nodes[id]
        const prevBound = !!prev && isBoundary(prev) && prev.parentId === this.levelId
        const nextBound = !!next && isBoundary(next) && next.parentId === this.levelId
        if (!prevBound && !nextBound) continue
        if (prevBound && nextBound && sameBoundary(prev, next)) continue
        changed.add(id)
      }
      // Selection needs the current faces, not the before/after component scopes used by settlers.
      if (changed.size)
        this.topology.syncBoundaries(
          this.levelId,
          levelBoundaries(nodes, this.levelId).filter(isBoundary),
        )
    }
    this.nodes = nodes
    const topology = this.topology.getLevelTopology(this.levelId)
    const geometryChanged = topology?.revision !== this.revision
    const candidates = queryNodes(nodes, {
      type: ['slab', 'ceiling', 'zone'],
      parentId: this.levelId,
    })
    // The slabs, ceilings and zones that are new, gone or changed since the last update.
    const changedCandidates: AnyNode[] = []
    const before = new Map(this.candidates.map((node) => [node.id, node]))
    for (const node of candidates) {
      const old = before.get(node.id)
      before.delete(node.id)
      if (old && sameCandidate(old, node)) continue
      changedCandidates.push(node)
      if (old) changedCandidates.push(old)
    }
    changedCandidates.push(...before.values())
    if (!geometryChanged && changedCandidates.length === 0) {
      this.candidates = candidates
      return this.records
    }
    this.revision = topology?.revision ?? -1
    const previous = new Map(this.geometry.map((room) => [room.key.zoneId, room]))
    // Rooms whose outline, spans and walls are unchanged keep their clear floor and area.
    const kept = new Set<RoomSelectionGeometry>()
    const matched = new Set<string>()
    const zones = candidates
      .filter(
        (node): node is ZoneNode =>
          node.type === 'zone' &&
          node.spaceRole === 'room' &&
          node.enclosureStatus !== 'open' &&
          !isMezzanineZone(node),
      )
      .sort((a, b) => a.id.localeCompare(b.id))
    const zoneBoundaries = new Map(
      zones.map((zone) => [
        zone,
        [...zone.boundaryWallIds, ...zone.boundarySeparatorIds].sort().join('|'),
      ]),
    )
    this.geometry = (topology?.rooms ?? []).flatMap((room) => {
      const boundaryIds = [...new Set(room.spans.map((span) => span.boundaryId))].sort().join('|')
      const available = zones.filter((zone) => !matched.has(zone.id))
      const zone =
        available.find((node) => zoneBoundaries.get(node) === boundaryIds) ??
        available.find(
          (node) =>
            !!node.seed && containsPoint([{ outer: room.polygon, holes: room.holes }], node.seed),
        )
      if (!zone) return []
      matched.add(zone.id)
      const old = previous.get(zone.id)
      const source = old && this.sources.get(old)
      let geometry: RoomSelectionGeometry
      if (old && source && sameZoneOutline(source.zone, zone) && source.room === room) {
        geometry = old
        kept.add(geometry)
      } else if (
        old &&
        source &&
        !old.mezzanine &&
        sameZoneOutline(source.zone, zone) &&
        sameTopologyRoom(source.room, room)
      ) {
        // The same room in a new topology revision: take the new revision's frame, keep the rest.
        geometry = {
          ...room,
          key: old.key,
          boundaryWallIds: old.boundaryWallIds,
          clearPolygon: old.clearPolygon,
          area: old.area,
          hitPolygon: [{ outer: room.polygon, holes: room.holes }],
          mezzanine: null,
        }
        kept.add(geometry)
      } else geometry = describeRoomGeometry(this.levelId, room, zone)
      this.sources.set(geometry, { room, zone })
      return [geometry]
    })
    const context = topology?.rooms[0]?.context
    if (context)
      for (const zone of candidates) {
        if (!isMezzanineZone(zone) || zone.spaceRole !== 'room') continue
        const hosted =
          zone.hostZoneId && this.geometry.some((room) => room.key.zoneId === zone.hostZoneId)
        if (!hosted) continue
        const old = previous.get(zone.id)
        const source = old && this.sources.get(old)
        const reuse =
          old?.mezzanine &&
          old.context === context &&
          old.mezzanine.hostZoneId === (zone.hostZoneId ?? '') &&
          source &&
          sameZoneOutline(source.zone, zone)
        const geometry = reuse ? old : describeMezzanineGeometry(this.levelId, zone, context)
        if (reuse) kept.add(geometry)
        else this.sources.set(geometry, { room: geometry, zone })
        this.geometry.push(geometry)
      }
    this.roomsById.clear()
    for (const room of this.geometry) this.roomsById.set(room.id, room)
    this.candidates = candidates
    // Only rooms whose geometry changed, or that a changed slab, ceiling or zone
    // belongs to (before or after the change), are described again.
    const previousRecords = new Map(this.records.map((record) => [record.zoneId, record]))
    const records = this.geometry.map((room) => {
      const old = previousRecords.get(room.key.zoneId)
      if (
        !old ||
        !kept.has(room) ||
        changedCandidates.some(
          (node) =>
            candidateRole(room, node) !== null || candidateRole(old.geometry, node) !== null,
        )
      )
        return describeRoom(room, candidates)
      return old.geometry === room ? old : { ...old, ...room, area: old.area, geometry: room }
    })
    if (
      records.length !== this.records.length ||
      records.some((record, i) => record !== this.records[i])
    )
      this.records = records
    return this.records
  }
}
