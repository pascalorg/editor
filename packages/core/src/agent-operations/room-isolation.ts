import { distanceToSegment } from '../lib/room-topology-index'
import type { Frame } from '../procedural-items/spatial'
import { nodeLevelFrame } from '../procedural-items/world-pose'
import { enclosureOf } from '../registry/enclosure'
import { levelOf } from '../runtime/dependencies'
import { levelById, roomById } from '../runtime/node-queries'
import type { AnyNode, WallNode, ZoneNode } from '../schema'
import {
  hasNativeTrait,
  isNativeRoofSegment,
  isNativeSlab,
  isNativeStair,
  isNativeWall,
} from '../schema/element-base-kinds'
import { itemPlanAabbInLevel } from '../services/item-space'
import { pointInPolygon, polygonArea } from '../services/plan-geometry'
import { isCeilingGeometry, isRoofGeometry } from '../services/roof-level'
import { stairFootprintAABB } from '../systems/stair/stair-footprint'
import { getWallCurveFrameAt } from '../systems/wall/wall-curve'
import { queryNodes } from './scene-queries'

type Pt = [number, number]
type Nodes = Readonly<Record<string, AnyNode>>

/** A node and every node it stands under, nearest first. */
export function ancestry(nodes: Nodes, node: AnyNode): AnyNode[] {
  const chain: AnyNode[] = []
  for (let at: AnyNode | undefined = node; at && !chain.includes(at); at = nodes[at.parentId ?? ''])
    chain.push(at)
  return chain
}

/** Margin around a room polygon (metres) when isolating it, so wall-hung art, curtains, trims and edge pieces stay visible. */
export const ROOM_ISOLATION_MARGIN_M = 0.45

const NON_SPATIAL_ISOLATION_TYPES: ReadonlySet<string> = new Set([
  'site',
  'building',
  'level',
  'zone',
  'unit',
  'element-type',
  'guide',
  'scan',
  'structural-grid',
  'construction-dimension',
  'measurement',
  'separator',
])

function distanceToRingEdges(point: Pt, ring: readonly Pt[]): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!
    const b = ring[(i + 1) % ring.length]!
    const d = distanceToSegment(point, a, b)
    if (d < best) best = d
  }
  return best
}

function pointStrictlyInZone(
  point: Pt,
  polygon: readonly Pt[],
  holes: readonly (readonly Pt[])[],
): boolean {
  if (!pointInPolygon(point, polygon as Pt[], true)) return false
  for (const hole of holes) {
    if (hole.length >= 3 && pointInPolygon(point, hole as Pt[], false)) return false
  }
  return true
}

function pointInOrNearZone(
  point: Pt,
  polygon: readonly Pt[],
  holes: readonly (readonly Pt[])[],
  margin: number,
): boolean {
  const poly = polygon as Pt[]
  if (pointInPolygon(point, poly, true)) {
    for (const hole of holes) {
      if (hole.length >= 3 && pointInPolygon(point, hole as Pt[], false)) {
        if (distanceToRingEdges(point, hole) > margin) return false
      }
    }
    return true
  }
  return distanceToRingEdges(point, polygon) <= margin
}

function cross2D(o: Pt, a: Pt, b: Pt): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
}

function segmentsIntersect(p1: Pt, p2: Pt, q1: Pt, q2: Pt): boolean {
  const d1 = cross2D(q1, q2, p1)
  const d2 = cross2D(q1, q2, p2)
  const d3 = cross2D(p1, p2, q1)
  const d4 = cross2D(p1, p2, q2)
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

function segmentToSegmentDistance(p1: Pt, p2: Pt, q1: Pt, q2: Pt): number {
  if (segmentsIntersect(p1, p2, q1, q2)) return 0
  return Math.min(
    distanceToSegment(p1, q1, q2),
    distanceToSegment(p2, q1, q2),
    distanceToSegment(q1, p1, p2),
    distanceToSegment(q2, p1, p2),
  )
}

function segmentToPolygonDistance(
  a: Pt,
  b: Pt,
  polygon: readonly Pt[],
  holes: readonly (readonly Pt[])[],
): number {
  let best = Number.POSITIVE_INFINITY
  const checkRing = (ring: readonly Pt[]) => {
    for (let i = 0; i < ring.length; i++) {
      const d = segmentToSegmentDistance(a, b, ring[i]!, ring[(i + 1) % ring.length]!)
      if (d < best) best = d
    }
  }
  checkRing(polygon)
  for (const hole of holes) {
    if (hole.length >= 2) checkRing(hole)
  }
  return best
}

function aabbIntersectsOrNearZone(
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  polygon: readonly Pt[],
  holes: readonly (readonly Pt[])[],
  margin: number,
): boolean {
  const corners: Pt[] = [
    [minX, minZ],
    [maxX, minZ],
    [maxX, maxZ],
    [minX, maxZ],
  ]
  const center: Pt = [(minX + maxX) / 2, (minZ + maxZ) / 2]
  if (pointInOrNearZone(center, polygon, holes, margin)) return true
  for (const c of corners) {
    if (pointInOrNearZone(c, polygon, holes, margin)) return true
  }
  for (const v of polygon) {
    if (
      v[0] >= minX - margin &&
      v[0] <= maxX + margin &&
      v[1] >= minZ - margin &&
      v[1] <= maxZ + margin
    ) {
      return true
    }
  }
  for (let i = 0; i < 4; i++) {
    if (segmentToPolygonDistance(corners[i]!, corners[(i + 1) % 4]!, polygon, holes) <= margin) {
      return true
    }
  }
  return false
}

function polygonIntersectsOrNearZone(
  poly: readonly Pt[],
  zonePolygon: readonly Pt[],
  holes: readonly (readonly Pt[])[],
  margin: number,
): boolean {
  if (poly.length < 3) return true
  for (const v of poly) {
    if (pointInOrNearZone(v, zonePolygon, holes, margin)) return true
  }
  const ring = poly as Pt[]
  for (const v of zonePolygon) {
    if (pointInPolygon(v, ring, true)) return true
  }
  for (let i = 0; i < poly.length; i++) {
    if (
      segmentToPolygonDistance(poly[i]!, poly[(i + 1) % poly.length]!, zonePolygon, holes) <= margin
    ) {
      return true
    }
  }
  return false
}

type PlanBox = { minX: number; minZ: number; maxX: number; maxZ: number }

/** The scene a room is isolated in, with the frames its nodes resolve kept for the whole pass. */
type Plan = { nodes: Nodes; frames: Map<string, Frame> }

/** Where a node stands in its level's plan; null for one that stores no place of its own. */
function planFrame({ nodes, frames }: Plan, node: AnyNode): Frame | null {
  const position = (node as { position?: unknown }).position
  if (!Array.isArray(position) || !Number.isFinite(position[0]) || !Number.isFinite(position[2]))
    return null
  if (!node.parentId || !nodes[node.parentId]) return null
  try {
    return nodeLevelFrame(node.id, nodes, new Set(), { cache: frames, planOnly: true })
  } catch {
    // A hosting graph that loops places nothing.
    return null
  }
}

const planPoint = ({ position }: Frame): Pt => [position[0], position[2]]

function boxAround(at: Frame, width: number, depth: number): PlanBox {
  const [x, z] = planPoint(at)
  const [along, , across] = at.axes
  const hx = (width * Math.abs(along[0]) + depth * Math.abs(across[0])) / 2
  const hz = (width * Math.abs(along[2]) + depth * Math.abs(across[2])) / 2
  return { minX: x - hx, minZ: z - hz, maxX: x + hx, maxZ: z + hz }
}

function footprintBox(plan: Plan, node: AnyNode, byId?: Map<string, AnyNode>): PlanBox | null {
  if (node.type === 'item') {
    const chain = byId ?? new Map(ancestry(plan.nodes, node).map((at) => [at.id as string, at]))
    const box = itemPlanAabbInLevel(node, chain, { nodes: plan.nodes })
    if (box) return box
  }
  const at = planFrame(plan, node)
  if (!at) return null
  const { width, depth, radius, spreadM, dimensions } = node as unknown as Record<string, unknown>
  const positive = (value: unknown): value is number => typeof value === 'number' && value > 0
  if (positive(width) && positive(depth)) return boxAround(at, width, depth)
  if (positive(radius)) return boxAround(at, radius * 2, radius * 2)
  if (positive(spreadM)) return boxAround(at, spreadM, spreadM)
  if (Array.isArray(dimensions) && positive(dimensions[0]) && positive(dimensions[2]))
    return boxAround(at, dimensions[0], dimensions[2])
  return null
}

/** A cabinet run is where its modules are, as well as where it is put. */
const isCabinetRun = (node: AnyNode) =>
  node.type === 'cabinet' || (node.type as string) === 'kitchen-cabinet'

function planPoints(plan: Plan, node: AnyNode): Pt[] {
  const at = planFrame(plan, node)
  const points: Pt[] = at ? [planPoint(at)] : []
  if (!isCabinetRun(node)) return points
  for (const childId of (node as { children?: readonly string[] }).children ?? []) {
    const child = plan.nodes[childId]
    if (child?.type !== 'cabinet-module' && child?.type !== 'item') continue
    const placed = planFrame(plan, child)
    if (placed) points.push(planPoint(placed))
  }
  return points
}

type Opening = AnyNode & { wallId?: string; position?: readonly number[]; width?: number }

function openingSpan(wall: WallNode, opening: Opening): { center: Pt; a: Pt; b: Pt } | null {
  const [dx, dz] = [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]]
  const length = Math.hypot(dx, dz)
  const along = opening.position?.[0] ?? 0
  if (length <= 1e-6 || !Number.isFinite(along)) return null
  const at = (u: number): Pt => [
    wall.start[0] + (dx / length) * u,
    wall.start[1] + (dz / length) * u,
  ]
  const half = (opening.width ?? 0) / 2
  return { center: at(along), a: at(along - half), b: at(along + half) }
}

function wallPoint(wall: WallNode, t: number): Pt {
  const { point } = getWallCurveFrameAt(wall, t)
  return [point.x, point.y]
}

/** The wall an opening is in: the one it names, else its parent. */
function wallOfOpening(nodes: Nodes, opening: Opening): WallNode | null {
  for (const id of [opening.wallId, opening.parentId]) {
    const wall = id ? nodes[id] : undefined
    if (isNativeWall(wall)) return wall
  }
  return null
}

/** The openings of each wall, by wall id. */
function openingsByWall(nodes: Nodes): Map<string, Opening[]> {
  const found = new Map<string, Opening[]>()
  for (const node of queryNodes(nodes, { type: ['door', 'window'] })) {
    if (!hasNativeTrait(node, 'wallCut')) continue
    const wall = wallOfOpening(nodes, node)
    if (wall) found.set(wall.id, [...(found.get(wall.id) ?? []), node])
  }
  return found
}

export type IsolatedRoomInfo = {
  id: string
  levelId: string
  levelHeight: number
  polygon: Pt[]
  holes: Pt[][]
  walls?: readonly string[]
  name?: string
  color?: string
}

/**
 * Resolves a node as an isolatable room: first through its registered `encloses` contribution
 * (`part === 'room'`), falling back to built-in `zone` when built-in definitions aren't loaded.
 */
export function resolveIsolatedRoom(
  nodes: Nodes,
  roomId: string | null | undefined,
): IsolatedRoomInfo | null {
  if (!roomId) return null
  const node = nodes[roomId]
  if (!node) return null
  const enc = enclosureOf(node, nodes)
  if (enc) {
    if (enc.part !== 'room' || enc.polygon.length < 3) return null
    const levelId = levelOf(nodes, node.id)
    const level = levelById(nodes, levelId)
    if (!levelId || !level) return null
    const rec = node as { name?: string; color?: string; boundaryWallIds?: readonly string[] }
    return {
      id: node.id,
      levelId,
      levelHeight: level.height ?? 2.5,
      polygon: enc.polygon as Pt[],
      holes: enc.holes as Pt[][],
      walls: enc.walls ?? rec.boundaryWallIds,
      name: rec.name,
      color: rec.color,
    }
  }
  const zone = roomById(nodes, roomId)
  if (!zone || zone.polygon.length < 3) return null
  const levelId = zone.parentId
  const level = levelById(nodes, levelId)
  if (!levelId || !level) return null
  return {
    id: zone.id,
    levelId,
    levelHeight: level.height ?? 2.5,
    polygon: zone.polygon as Pt[],
    holes: (zone.holes ?? []) as Pt[][],
    walls: zone.boundaryWallIds,
    name: zone.name,
    color: zone.color,
  }
}

function wallTouchesZone(
  wall: WallNode,
  openings: readonly Opening[],
  zone: Pick<IsolatedRoomInfo, 'polygon' | 'holes' | 'walls'>,
  margin: number,
): boolean {
  if (zone.walls?.includes(wall.id)) return true
  const { polygon, holes } = zone
  const length = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
  if (length <= 1e-4) return pointInOrNearZone(wallPoint(wall, 0), polygon, holes, margin)

  // Use a boundary-thickness tolerance along the wall span so a wall that only meets the room at
  // one corner endpoint does not retain a long outside wing.
  const tightTol = Math.min(margin, Math.max((wall.thickness ?? 0.2) * 0.6 + 0.04, 0.18))
  const steps = Math.max(8, Math.ceil(length / 0.2))
  const segLen = length / steps
  let insideLen = 0
  let overlapLen = 0
  for (let i = 0; i < steps; i++) {
    const pt = wallPoint(wall, (i + 0.5) / steps)
    if (pointStrictlyInZone(pt, polygon, holes)) {
      insideLen += segLen
      overlapLen += segLen
    } else if (
      distanceToRingEdges(pt, polygon) <= tightTol ||
      holes.some((hole) => hole.length >= 2 && distanceToRingEdges(pt, hole) <= tightTol)
    ) {
      overlapLen += segLen
    }
  }
  if (insideLen > 1e-4 || overlapLen >= Math.min(length * 0.45, 0.5)) return true

  // Retain walls hosting an opening whose span actually opens onto this room.
  return openings.some((opening) => {
    const span = openingSpan(wall, opening)
    return span !== null && spanNearZone(span, polygon, holes, tightTol)
  })
}

function spanNearZone(
  { center, a, b }: { center: Pt; a: Pt; b: Pt },
  polygon: readonly Pt[],
  holes: readonly (readonly Pt[])[],
  margin: number,
): boolean {
  return (
    pointInOrNearZone(center, polygon, holes, margin) ||
    segmentToPolygonDistance(a, b, polygon, holes) <= margin
  )
}

function outlineOf(zone: ZoneNode): { polygon: Pt[]; holes: Pt[][] } {
  return { polygon: zone.polygon as Pt[], holes: (zone.holes ?? []) as Pt[][] }
}

function asPlanPoint(value: unknown): Pt | null {
  if (!Array.isArray(value) || !Number.isFinite(value[0]) || !Number.isFinite(value[1])) return null
  return [value[0], value[1]]
}

function asPlanPolygon(value: unknown): Pt[] | null {
  if (!Array.isArray(value) || value.length < 3) return null
  const points = value.map(asPlanPoint)
  return points.every((point) => point !== null) ? points : null
}

/**
 * What to hide so only `zoneId` stands on `levelId`, as sorted unique ids: the other levels, the
 * level's roofs and ceilings, its other rooms, and every slab, wall, opening, stair and object
 * farther from the room than ROOM_ISOLATION_MARGIN_M. What stores no place is left shown.
 */
export function isolatedZoneHiddenIds(
  nodes: Nodes,
  levelId: string,
  zoneId: string,
  /** Keep the floor's roofs, and the ceilings over the room, judged by outline as slabs are. */
  { keepCovers = false }: { keepCovers?: boolean } = {},
): string[] {
  const level = levelById(nodes, levelId)
  const room = resolveIsolatedRoom(nodes, zoneId)
  if (!level || !room || room.levelId !== levelId) return []
  const { polygon, holes } = room
  const margin = ROOM_ISOLATION_MARGIN_M
  const plan: Plan = { nodes, frames: new Map() }
  const openings = openingsByWall(nodes)
  const byId = new Map<string, AnyNode>([[level.id, level]])
  const hidden = new Set<string>()

  const boxNear = (box: PlanBox) =>
    aabbIntersectsOrNearZone(box.minX, box.minZ, box.maxX, box.maxZ, polygon, holes, margin)
  const pointNear = (point: Pt) => pointInOrNearZone(point, polygon, holes, margin)
  const keepIf = (node: AnyNode, near: boolean) => {
    if (!near) hidden.add(node.id)
  }

  const onLevel: AnyNode[] = []
  // biome-ignore lint/plugin: every node, of any kind, is either in the room or hidden
  for (const node of Object.values(nodes)) {
    if (node.type === 'level') {
      if (node.id !== levelId) hidden.add(node.id)
      continue
    }
    if (levelOf(nodes, node.id) !== levelId) continue
    byId.set(node.id, node)
    onLevel.push(node)
  }

  /** The building itself, settled before what it holds; false for a node the later passes judge. */
  const settleStructure = (node: AnyNode): boolean => {
    const roof = isRoofGeometry(node) || isNativeRoofSegment(node)
    if (roof || (!keepCovers && isCeilingGeometry(node))) {
      if (!keepCovers) hidden.add(node.id)
      return true
    }
    if (node.id === zoneId || resolveIsolatedRoom(nodes, node.id)) {
      keepIf(node, node.id === zoneId)
      return true
    }
    if (isNativeSlab(node)) {
      keepIf(
        node,
        node.zoneIds?.includes(zoneId) === true ||
          polygonIntersectsOrNearZone(node.polygon as Pt[], polygon, holes, margin),
      )
      return true
    }
    if (isNativeWall(node)) {
      keepIf(node, wallTouchesZone(node, openings.get(node.id) ?? [], room, margin))
      return true
    }
    if (isNativeStair(node)) {
      const box = stairFootprintAABB(node, nodes)
      const at = box ? null : planFrame(plan, node)
      keepIf(node, box ? boxNear(box) : !at || pointNear(planPoint(at)))
      return true
    }
    return NON_SPATIAL_ISOLATION_TYPES.has(node.type)
  }
  const placed = onLevel.filter((node) => !settleStructure(node))

  const underHidden = (node: AnyNode) =>
    ancestry(nodes, node).some((at) => at.id !== node.id && at.id !== levelId && hidden.has(at.id))

  const near = (node: AnyNode): boolean => {
    if (hasNativeTrait(node, 'wallCut')) {
      const wall = wallOfOpening(nodes, node)
      const span = wall && openingSpan(wall, node)
      if (wall) return !hidden.has(wall.id) && (!span || spanNearZone(span, polygon, holes, margin))
    }
    const record = node as unknown as Record<string, unknown>
    const outline = asPlanPolygon(record.polygon)
    if (outline) return polygonIntersectsOrNearZone(outline, polygon, holes, margin)
    const [start, end] = [asPlanPoint(record.start), asPlanPoint(record.end)]
    if (start && end)
      return (
        pointNear(start) ||
        pointNear(end) ||
        segmentToPolygonDistance(start, end, polygon, holes) <= margin
      )
    const box = footprintBox(plan, node, byId)
    if (box && boxNear(box)) return true
    const points = planPoints(plan, node)
    if (isCabinetRun(node) || !box)
      return points.some(pointNear) || (points.length === 0 && box === null)
    return false
  }
  // A run is judged before the modules and items it carries, which go with it.
  for (const node of [
    ...placed.filter(isCabinetRun),
    ...placed.filter((node) => !isCabinetRun(node)),
  ])
    keepIf(node, !underHidden(node) && near(node))

  return [...hidden].sort()
}

/**
 * The room that holds or borders a node on its level: what the "/" local view isolates when an
 * item, a cabinet, an opening or a wall is selected instead of the room.
 */
export function resolveContainingZoneId(
  nodes: Nodes,
  nodeId: string,
  preferredZoneId?: string | null,
): ZoneNode['id'] | null {
  const node = nodes[nodeId]
  if (!node) return null
  if (resolveIsolatedRoom(nodes, node.id)) return node.id as ZoneNode['id']
  const opening = hasNativeTrait(node, 'wallCut') ? node : null
  const wall = isNativeWall(node) ? node : opening && wallOfOpening(nodes, opening)
  const levelId = levelOf(nodes, node.id) ?? (wall && levelOf(nodes, wall.id))
  if (!levelId) return null
  const rooms = queryNodes(nodes, { parentId: levelId })
    .map((candidate) => resolveIsolatedRoom(nodes, candidate.id))
    .filter((room): room is IsolatedRoomInfo => room !== null)
  const margin = ROOM_ISOLATION_MARGIN_M

  const smallest = (candidates: IsolatedRoomInfo[]): ZoneNode['id'] | null =>
    ((
      candidates.find((candidate) => candidate.id === preferredZoneId) ??
      [...candidates].sort(
        (a, b) => polygonArea(a.polygon) - polygonArea(b.polygon) || a.id.localeCompare(b.id),
      )[0]
    )?.id as ZoneNode['id'] | undefined) ?? null

  if (wall) {
    const [dx, dz] = [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]]
    const length = Math.hypot(dx, dz) || 1
    const span = opening && openingSpan(wall, opening)
    const center = span?.center ?? wallPoint(wall, 0.5)
    const reach = Math.max((wall.thickness ?? 0.2) * 0.75, 0.25)
    const sides = [1, -1].map(
      (side): Pt => [
        center[0] - (dz / length) * reach * side,
        center[1] + (dx / length) * reach * side,
      ],
    )
    const openings = opening ? [] : (openingsByWall(nodes).get(wall.id) ?? [])
    return smallest(
      rooms.filter((room) => {
        const { polygon, holes } = room
        if (sides.some((point) => pointStrictlyInZone(point, polygon, holes))) return true
        if (!opening) return wallTouchesZone(wall, openings, room, margin)
        return span
          ? spanNearZone(span, polygon, holes, margin)
          : pointInOrNearZone(center, polygon, holes, margin)
      }),
    )
  }

  const plan: Plan = { nodes, frames: new Map() }
  const probes = planPoints(plan, node)
  for (const box of [
    footprintBox(plan, node),
    isNativeStair(node) ? stairFootprintAABB(node, nodes) : null,
  ])
    if (box) probes.push([(box.minX + box.maxX) / 2, (box.minZ + box.maxZ) / 2])
  const outline = asPlanPolygon((node as { polygon?: unknown }).polygon)
  if (outline)
    probes.push([
      outline.reduce((sum, [x]) => sum + x, 0) / outline.length,
      outline.reduce((sum, [, z]) => sum + z, 0) / outline.length,
    ])

  const containing = rooms.filter((room) =>
    probes.some((point) => pointStrictlyInZone(point, room.polygon, room.holes)),
  )
  if (containing.length > 0) return smallest(containing)

  // A piece hung on a wall's face may stand just outside its room's outline.
  const nearby = rooms
    .map((room) => ({
      room,
      distance: Math.min(...probes.map((point) => distanceToRingEdges(point, room.polygon))),
    }))
    .filter((entry) => entry.distance <= margin)
    .sort((a, b) => a.distance - b.distance || a.room.id.localeCompare(b.room.id))
  return (
    ((nearby.find((entry) => entry.room.id === preferredZoneId) ?? nearby[0])?.room.id as
      | ZoneNode['id']
      | undefined) ?? null
  )
}
