import { verticalLevelIndexes } from '../intent/level-index'
import { cross, subtract } from '../intent/surfaces'
import { surfaceHostOf } from '../registry/surface-host'
import { hasNodeQueries, roomById } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId, CeilingNode, LevelNode, SlabNode, ZoneNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { resolveCeilingHeight, roomFlatTop, roomTop } from '../services/level-height'
import { getLevelElevations, getStoredLevelHeight } from '../services/storey'
import { pointInPolygon, pointOnPolygonBoundary } from '../systems/slab/slab-support'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { earcut } from './earcut'
import { area, difference, type MultiPolygon, type Ring, union } from './polygon-boolean'
import { polygonInteriorPoint } from './polygon-label'
import { roomDrawnFloor } from './room-drawn-floor'
import { roomFloorPlate } from './room-floor-plate'
import { levelBaseElevationAt } from './terrain-support-query'

type Vec2 = readonly [number, number]
const round6 = (x: number) => Math.round(x * 1e6) / 1e6
type Tri2 = readonly [Vec2, Vec2, Vec2]

export type RoomVolumeResult = {
  /** Elevations in level-local metres. Means are weighted by floor area. */
  baseY: number
  minTopY: number
  maxTopY: number
  meanTopY: number
  /** Clear heights above the base in metres, clamped at zero. */
  minClearHeight: number
  maxClearHeight: number
  meanClearHeight: number
  /** Plan floor area in m² (same rules as room area). */
  floorArea: number
  edgeLengths: number[]
  perimeter: number
  footprint: MultiPolygon
  cut: boolean
  /** Actual top/ceiling surface area in m² (follows roof slopes). */
  ceilingArea: number
  /** Actual perimeter wall surface area in m² (follows raked tops). */
  wallArea: number
  /** Exact 3D enclosed volume in m³. */
  volume: number
  /** True when the room top varies across its plan footprint (e.g. under a sloped roof). */
  sloped: boolean
  /** Upper storey ids this room volume reaches through. */
  crossedLevelIds: string[]
  section(levelId: string): Ring[]
  /** Level-local 3D top surface triangles `[x0, y0, z0, x1, y1, z1, x2, y2, z2, ...]`. */
  topTriangles: Float32Array
  /** Level-local 3D perimeter side wall triangles `[x0, y0, z0, ...]`. */
  wallQuads: Float32Array
  /** Level-local 3D floor triangles `[x0, y0, z0, ...]`. */
  floorTriangles: Float32Array
  /** Level-local 3D line segments for floor, top perimeter, creases, and corners. */
  outlineSegments: Float32Array
}

function triangulateFootprint(outer: Ring, holes: readonly Ring[]): Tri2[] {
  if (outer.length < 3) return []
  const vertices = [outer, ...holes].flat()
  let start = outer.length
  const indices = earcut(
    vertices.flat(),
    2,
    holes.map((hole) => {
      const index = start
      start += hole.length
      return index
    }),
  )
  const tris: Tri2[] = []
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = vertices[indices[i]!]!
    const b = vertices[indices[i + 1]!]!
    const c = vertices[indices[i + 2]!]!
    if (triangleArea2D(a, b, c) > 1e-9) tris.push([a, b, c])
  }
  return tris
}

function triangleArea2D(a: Vec2, b: Vec2, c: Vec2): number {
  return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) * 0.5
}

type Finishes = {
  level: LevelNode
  floors: Map<string, SlabNode[]>
  ceilings: Map<string, CeilingNode>
}

// A schedule or export can ask for every room of a storey. Walk its children once.
function levelFinishes(level: AnyNode | undefined, nodes: Nodes) {
  if (level?.type !== 'level') return
  const cache = nodeRecordVersion(nodes) === undefined ? undefined : roomVolumes(nodes).finishes
  const hit = cache?.get(level.id)
  if (hit) return hit
  const floors = new Map<string, SlabNode[]>()
  const ceilings = new Map<string, CeilingNode>()
  for (const id of level.children ?? []) {
    const node = nodes[id]
    if (node?.type === 'ceiling' && node.zoneId && !ceilings.has(node.zoneId))
      ceilings.set(node.zoneId, node)
    if (isNativeSlab(node))
      for (const room of node.zoneIds ?? []) {
        const plates = floors.get(room)
        if (plates) plates.push(node)
        else floors.set(room, [node])
      }
  }
  const result = { level, floors, ceilings }
  cache?.set(level.id, result)
  return result
}

export function resolveDefaultRoomBaseElevation(zone: ZoneNode, nodes: Nodes): number {
  const levelId = zone.parentId ?? ''
  if (zone.hasFloor !== false || roomDrawnFloor(nodes, zone.id)) {
    const slabs = levelFinishes(nodes[levelId], nodes)?.floors.get(zone.id)
    const plate = slabs && roomFloorPlate(slabs, zone.id)
    if (plate) return plate.elevation
    const drawn = roomDrawnFloor(nodes, zone.id)
    const linked = drawn ? nodes[drawn.slabId] : undefined
    if (isNativeSlab(linked)) return linked.elevation
  }
  const [x, z] = polygonInteriorPoint(zone)
  return zone.floor?.elevation ?? levelBaseElevationAt(nodes, levelId, x, z)
}

/** A room whose top follows a roof has no ceiling: the roof is what it is under. */
export function roomFollowsSurface(room: ZoneNode, nodes: Nodes) {
  return !!roomTop(room, nodes) && roomFlatTop(room, nodes) === undefined
}

export function roomCeilingSuppressed(ceiling: CeilingNode, nodes: Nodes) {
  const room = roomById(nodes, ceiling.zoneId)
  return !!(ceiling.boundary === 'auto' && room && roomFollowsSurface(room, nodes))
}

export function resolveDefaultRoomTopElevation(
  zone: ZoneNode,
  nodes: Nodes,
  baseY: number,
): number {
  const finishes = levelFinishes(nodes[zone.parentId ?? ''], nodes)
  if (finishes) {
    const { level, ceilings } = finishes
    const linkedCeiling =
      ceilings.get(zone.id) ?? (zone.hostZoneId && ceilings.get(zone.hostZoneId))
    return linkedCeiling
      ? resolveCeilingHeight(linkedCeiling, nodes as Record<AnyNodeId, AnyNode>)
      : getStoredLevelHeight(level)
  }
  return baseY + (zone.ceilingHeight ?? 2.7)
}

// Splitting and clipping interpolate all ordinates together. A cell is convex and lies
// on a single plane of each covering segment, so a plane comparison is a half-space.
type Vertex = [number, number, ...number[]]
type Cell = Vertex[]
const EPS = 1e-8
function clip(cell: Cell, distance: (p: Vertex) => number): Cell {
  const result: Cell = []
  let a = cell.at(-1)
  if (!a) return result
  let da = distance(a)
  for (const b of cell) {
    const db = distance(b)
    if ((da < -EPS && db > EPS) || (da > EPS && db < -EPS)) {
      const t = da / (da - db)
      result.push(a.map((v, i) => v + (b[i]! - v) * t) as Vertex)
    }
    if (db >= -EPS) result.push(b)
    a = b
    da = db
  }
  return result
}

function split(cells: Cell[], side: (p: Vertex) => number) {
  return cells.flatMap((cell) =>
    cell.some((p) => side(p) > EPS) && cell.some((p) => side(p) < -EPS)
      ? [clip(cell, side), clip(cell, (p) => -side(p))]
      : [cell],
  )
}

function* triangles(cell: Cell) {
  for (let i = 2; i < cell.length; i++) yield [cell[0]!, cell[i - 1]!, cell[i]!] as const
}

// Resolve the upper envelope of overlapping caps. Keeping the winning
// height at each vertex also handles two planes crossing away from either ridge.
function envelope(cells: Cell[], start: number, end: number) {
  for (let i = start + 1; i < end; i++) {
    cells = split(cells, (p) => p[i]! - p[start]!)
    for (const cell of cells) for (const p of cell) p[start] = Math.max(p[start]!, p[i]!)
  }
  return cells
}

type Nodes = Readonly<Record<string, AnyNode>>
function computeUncachedRoomVolume(
  zone: ZoneNode,
  nodes: Nodes,
  openings: MultiPolygon,
  elevations: ReturnType<typeof getLevelElevations>,
  baseY: number,
  top: NonNullable<ZoneNode['top']>,
): RoomVolumeResult | null {
  roomVolumeDiagnostics.computations++
  // Earcut needs disjoint, enclosed holes. An edge cut is part of the outer ring.
  const plan = zone.holes?.length
    ? difference(zone.polygon, union(zone.holes))
    : [{ outer: zone.polygon, holes: [] }]
  const gross = area(plan)
  if (!(gross > EPS)) return null
  let footprint = openings.length ? difference(plan, openings) : plan
  const planArea = area(footprint)
  const level = elevations.get(zone.parentId ?? '')
  const origin = level?.baseY ?? 0
  const get = (id: string) => nodes[id]
  const target = 'target' in top ? get(top.target) : undefined
  const faces =
    target &&
    surfaceHostOf(target)
      ?.underside?.(target, get)
      .filter((f) => !f.past)
  const offset = 'target' in top ? top.offset : 0
  const datum = elevations.get(target?.parentId ?? '')
  const shift = (datum?.baseY ?? 0) - origin + offset
  const flat = !('target' in top)
    ? top.value
    : level && top.target === zone.parentId
      ? level.height + offset
      : null
  if (flat === null && !faces?.length) return null
  let cells: Cell[] = footprint.flatMap(({ outer, holes }) =>
    triangulateFootprint(outer, holes).map((tri) => tri.map(([x, z]): Vertex => [x, z])),
  )
  for (const { outline } of faces ?? []) {
    for (const [i, [x, z]] of outline.entries()) {
      const [u, v] = outline[(i + 1) % outline.length]!
      cells = split(cells, (p) => (p[0] - x) * (v - z) - (p[1] - z) * (u - x))
    }
  }
  const pieces: Cell[] = []
  let maxTopY = -Infinity,
    minTopY = Infinity
  let volume = 0,
    ceilingArea = 0,
    wallArea = 0,
    floorArea = 0
  const tops: number[] = [],
    bottoms: number[] = [],
    sides: number[] = [],
    outline: number[] = []
  const boundaries = footprint
    .flatMap(({ outer, holes }) => [outer, ...holes])
    .flatMap((r) => r.map((p, i) => [p, r[(i + 1) % r.length]!] as const))
  for (const cell of cells) {
    const center: Vec2 = [
      cell.reduce((s, p) => s + p[0], 0) / cell.length,
      cell.reduce((s, p) => s + p[1], 0) / cell.length,
    ]
    const planes = faces?.filter(
      ({ outline }) =>
        pointInPolygon(...center, outline) || pointOnPolygonBoundary(...center, outline),
    )
    if (flat === null && !planes?.length) return null
    const facet = cell.map(
      ([x, z]): Vertex => [
        x,
        z,
        ...(flat !== null ? [flat] : planes!.map((f) => f.at(x, z) + shift)),
      ],
    )
    for (const face of envelope([facet], 2, facet[0]!.length)) {
      for (const p of face) {
        maxTopY = Math.max(maxTopY, p[2]!)
        minTopY = Math.min(minTopY, p[2]!)
      }
      const piece = clip(face, (p) => p[2]! - baseY).map((p): Vertex => [p[0], p[1], baseY, p[2]!])
      if (piece.length < 3 || !piece.some((p) => p[3]! > p[2]! + EPS)) continue
      pieces.push(piece)
      const pos = (p: Vertex, i: number): [number, number, number] => [p[0], p[i]!, p[1]]
      for (const t of triangles(piece)) {
        const [a, b, c] = t
        const size = triangleArea2D([a[0], a[1]], [b[0], b[1]], [c[0], c[1]])
        if (size < EPS * EPS) continue
        floorArea += size
        volume += size * ((a[3]! + b[3]! + c[3]!) / 3 - baseY)
        // Earcut is counterclockwise in x,z, hence points down in x,y,z.
        bottoms.push(...pos(a, 2), ...pos(b, 2), ...pos(c, 2))
        const u = pos(a, 3),
          v = pos(b, 3),
          w = pos(c, 3)
        tops.push(...u, ...w, ...v)
        ceilingArea += Math.hypot(...cross(subtract(v, u), subtract(w, u))) / 2
      }
      for (const [i, a] of piece.entries()) {
        const b = piece[(i + 1) % piece.length]!
        const length = Math.hypot(a[0] - b[0], a[1] - b[1])
        if (length < EPS) continue
        const onSegment = (u: Vertex, p: Vec2, q: Vec2) =>
          Math.abs((u[0] - p[0]) * (q[1] - p[1]) - (u[1] - p[1]) * (q[0] - p[0])) <=
            EPS * Math.hypot(q[0] - p[0], q[1] - p[1]) &&
          (u[0] - p[0]) * (u[0] - q[0]) + (u[1] - p[1]) * (u[1] - q[1]) <= EPS
        if (!boundaries.some(([p, q]) => onSegment(a, p, q) && onSegment(b, p, q))) continue
        wallArea += (length * (a[3]! - a[2]! + (b[3]! - b[2]!))) / 2
        if (b[3]! > baseY + EPS) sides.push(...pos(a, 2), ...pos(b, 3), ...pos(b, 2))
        if (a[3]! > baseY + EPS) sides.push(...pos(a, 2), ...pos(a, 3), ...pos(b, 3))
        outline.push(...pos(a, 2), ...pos(b, 2), ...pos(a, 3), ...pos(b, 3))
        if (boundaries.some(([p]) => Math.hypot(p[0] - a[0], p[1] - a[1]) < EPS))
          outline.push(...pos(a, 2), ...pos(a, 3))
      }
    }
  }
  if (!Number.isFinite(minTopY)) minTopY = maxTopY = baseY
  if (floorArea < planArea - EPS)
    footprint = union(pieces.map((cell) => cell.map(([x, z]): [number, number] => [x, z])))
  footprint.sort((a, b) => area([b]) - area([a]))
  const edgeLengths = footprint.flatMap(({ outer, holes }) =>
    [outer, ...holes].flatMap((ring) =>
      ring.map(([x, z], i) => {
        const [u, v] = ring[(i + 1) % ring.length]!
        return Math.hypot(x - u, z - v)
      }),
    ),
  )
  const mean = floorArea ? volume / floorArea : 0
  const crossings = new Map(sectionPlanes(elevations, zone, baseY, maxTopY))
  const sections = new Map<string, Ring[]>()
  return {
    footprint,
    cut: floorArea < gross - EPS,
    edgeLengths,
    perimeter: edgeLengths.reduce((sum, length) => sum + length, 0),
    baseY: round6(baseY),
    minTopY: round6(minTopY),
    maxTopY: round6(maxTopY),
    minClearHeight: round6(Math.max(0, minTopY - baseY)),
    maxClearHeight: round6(Math.max(0, maxTopY - baseY)),
    meanClearHeight: round6(mean),
    meanTopY: round6(baseY + mean),
    volume: round6(volume),
    wallArea: round6(wallArea),
    ceilingArea: round6(ceilingArea),
    floorArea: round6(floorArea),
    sloped: maxTopY - minTopY > EPS,
    crossedLevelIds: [...crossings.keys()],
    section(id) {
      if (!crossings.has(id)) return []
      if (sections.has(id)) return sections.get(id)!
      const y = crossings.get(id)!
      const rings = pieces
        .filter((cell) => cell.some((p) => p[3]! > y + EPS))
        .map((cell) => clip(cell, (p) => p[3]! - y).map(([x, z]): [number, number] => [x, z]))
      const result = simpleRings(union(rings))
      sections.set(id, result)
      return result
    },
    topTriangles: new Float32Array(tops),
    floorTriangles: new Float32Array(bottoms),
    wallQuads: new Float32Array(sides),
    outlineSegments: new Float32Array(outline),
  }
}

// Plates accept simple rings. Partition a section around any surviving islands.
export function simpleRings(section: MultiPolygon) {
  return section.flatMap(({ outer, holes }) =>
    holes.length
      ? triangulateFootprint(outer, holes).map((t) => t.map(([x, z]): [number, number] => [x, z]))
      : [outer],
  )
}

type Elevations = ReturnType<typeof getLevelElevations>

// Every piece starts at baseY. Only planes between it and the peak affect the sections.
function sectionPlanes(levels: Elevations, room: ZoneNode, base: number, peak: number) {
  const level = levels.get(room.parentId ?? '')
  const planes: [string, number][] = []
  if (level)
    for (const [id, other] of levels) {
      const y = other.baseY - level.baseY
      if (other.buildingId === level.buildingId && y > Math.max(0, base) + EPS && y < peak - EPS)
        planes.push([id, y])
    }
  return planes
}

// Different drafts can share every contributing section, including its union.
const masks = new WeakMap<Ring[], MultiPolygon>()
const merged = new WeakMap<Ring[], { next: Ring[]; rings: Ring[] }>()
function mergeSections(prior: Ring[] | undefined, next: Ring[]) {
  if (!prior) return next
  const hit = merged.get(prior)
  if (hit?.next === next) return hit.rings
  const rings = simpleRings(union([...prior, ...next]))
  merged.set(prior, { next, rings })
  return rings
}

function createRoomVolumes(nodes: Nodes) {
  const elevations = getLevelElevations(nodes)
  const rooms = new WeakMap<ZoneNode, RoomVolumeResult | null>()
  const openings = new Map<string, Ring[]>()
  const levelY = (room: ZoneNode) => elevations.get(room.parentId ?? '')?.baseY ?? 0
  const open: ZoneNode[] = []
  const tops = verticalLevelIndexes(nodes).tops
  if (tops.size) {
    const above = new Map<string | null, number>()
    for (const [id, level] of [...elevations].sort((a, b) => b[1].baseY - a[1].baseY)) {
      const next = above.get(level.buildingId)
      above.set(level.buildingId, level.baseY)
      if (next === undefined) continue
      for (const [key, origin] of [
        [id, level.baseY],
        [`top:${id}`, level.baseY + level.height],
      ] as const)
        for (const { id: owner, height } of tops.get(key) ?? []) {
          if (origin + height <= next + EPS) break
          const room = roomById(nodes, owner)
          if (room) open.push(room)
        }
    }
    open.reverse()
  }
  // Settle from the bottom up. Every upper room sees exactly the union its floor saw.
  let cursor = 0
  function sections(below = Infinity) {
    while (cursor < open.length && levelY(open[cursor]!) < below) {
      const volume = shape(open[cursor++]!)
      for (const id of volume?.crossedLevelIds ?? [])
        openings.set(id, mergeSections(openings.get(id), volume!.section(id)))
    }
    return openings
  }
  function shape(room: ZoneNode): RoomVolumeResult | null {
    if (rooms.has(room)) return rooms.get(room) ?? null
    const cuts = sections(levelY(room)).get(room.parentId ?? '')
    if (cuts && !masks.has(cuts)) masks.set(cuts, union(cuts))
    const mask = cuts ? masks.get(cuts)! : []
    const baseY = resolveDefaultRoomBaseElevation(room, nodes)
    // Settlement, hand previews and rendering can expose the same geometry
    // through different indexed records. Reuse it only while every input agrees.
    const top = roomTop(room, nodes) ?? {
      value: resolveDefaultRoomTopElevation(room, nodes, baseY),
    }
    const target = 'target' in top ? nodes[top.target] : undefined
    const inputs = hasNodeQueries(nodes)
      ? [
          room.parentId,
          room.holes,
          baseY,
          ...(cuts ?? []),
          ...('target' in top ? [top.target, top.offset, top.feature] : [top.value]),
          target,
          target && (elevations.get(target.parentId ?? '')?.baseY ?? 0) - levelY(room),
          target && elevations.get(target.id)?.height,
          ...((target && surfaceHostOf(target)?.members?.(target, (id) => nodes[id])) || []),
        ]
      : null
    // A drag alternates free previews with zero-offset offers from every covering roof.
    const key = target && 'target' in top && !top.offset ? target : room.polygon
    const cache = recent.get(room.polygon) ?? new WeakMap<object, CachedVolume>()
    const hit = cache.get(key)
    // The reported peak is rounded. Include the entire rounding interval when checking reuse.
    const planes = (levels: Elevations) =>
      sectionPlanes(levels, room, baseY, (hit?.result?.maxTopY ?? 0) + 1e-6)
    const result =
      inputs &&
      hit &&
      hit.inputs.length === inputs.length &&
      hit.inputs.every((v, i) => v === inputs[i]) &&
      (hit.elevations === elevations ||
        areSemanticValuesEqual(planes(hit.elevations), planes(elevations)))
        ? hit.result
        : computeUncachedRoomVolume(room, nodes, mask, elevations, baseY, top)
    if (inputs) {
      cache.set(key, { inputs, result, elevations })
      recent.set(room.polygon, cache)
    }
    rooms.set(room, result)
    return result
  }
  return { sections, shape, open, finishes: new Map<string, Finishes>() }
}

export const roomVolumeDiagnostics = { computations: 0 }
type CachedVolume = { elevations: Elevations; inputs: unknown[]; result: RoomVolumeResult | null }
const recent = new WeakMap<object, WeakMap<object, CachedVolume>>()
const snapshots = new WeakMap<
  object,
  { version: number; index: ReturnType<typeof createRoomVolumes> }
>()
export function roomVolumes(nodes: Nodes) {
  const version = nodeRecordVersion(nodes)
  if (version === undefined) return createRoomVolumes(nodes)
  const entry = snapshots.get(nodes)
  if (entry?.version === version) return entry.index
  const index = createRoomVolumes(nodes)
  snapshots.set(nodes, { version, index })
  return index
}

export function computeRoomVolume(zone: ZoneNode, nodes: Nodes) {
  return roomVolumes(nodes).shape(zone)
}

/** What is over a mezzanine: the top its host was given, at its lowest, or its storey's. */
export function mezzanineCeiling(nodes: Nodes, zone: ZoneNode, storeyPlane: number): number {
  return roomTop(zone, nodes)
    ? (computeRoomVolume(zone, nodes)?.minTopY ?? storeyPlane)
    : storeyPlane
}

// Plan readers need no mesh for ordinary rooms on an uncut floor.
export function roomFloorCuts(nodes: Nodes) {
  let index: ReturnType<typeof roomVolumes>
  return (room: ZoneNode) => {
    if (room.spaceRole !== 'room') return
    index ??= roomVolumes(nodes)
    if (!roomTop(room, nodes) && !index.sections().has(room.parentId ?? '')) return
    const volume = index.shape(room)
    return volume?.cut ? volume : undefined
  }
}

export function changedRoomFloors(
  before: Nodes,
  after: Nodes,
  pending: Iterable<string> = [],
  replay = false,
) {
  const levels = new Set(pending)
  const a = roomVolumes(before).sections()
  const b = roomVolumes(after).sections()
  // Replayed plates may be stale even when both sets of sections agree.
  for (const id of new Set([...a.keys(), ...b.keys()]))
    if (replay || !areSemanticValuesEqual(a.get(id), b.get(id))) levels.add(id)
  return levels
}
