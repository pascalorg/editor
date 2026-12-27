import type { WallNode } from '../../schema'
import type { PortLink } from '../../schema/port-link'
import {
  calculateJunctionIntersections,
  calculateLevelMiters,
  findJunctions,
  type Junction,
  pointOnWallSegment,
  type WallEndMiters,
  type WallIntersections,
  type WallMiterData,
  wallEndKey,
} from './wall-mitering'

type End = 'start' | 'end'
type Port = End | 'through'
export type WallLinks = ReadonlyMap<string, readonly PortLink[]>

export interface WallJoinMiters extends WallEndMiters {
  readonly junctionData: ReadonlyMap<Junction, WallIntersections>
}

export interface WallJoinIndex {
  readonly walls: readonly WallNode[]
  readonly links: WallLinks
  readonly junctions: readonly Junction[]
  atEnd(id: string, end: End): Junction | undefined
  taps(id: string): readonly Junction[]
  solve(facePadding?: number): WallJoinMiters
}

export interface WallPort {
  wall: WallNode
  port: Port
  order: number
}

function isPort(port: string): port is Port {
  return port === 'start' || port === 'end' || port === 'through'
}

function checkLevel(walls: readonly WallNode[]) {
  const ids = new Set<string>()
  for (const wall of walls) {
    if (wall.parentId !== walls[0]!.parentId || ids.has(wall.id)) {
      throw Error('Expected distinct walls in one level')
    }
    ids.add(wall.id)
  }
}

// Use one identity per port. A short wall can have two different ends at the same point.
export function levelPorts(walls: readonly WallNode[]) {
  checkLevel(walls)
  const ports = new Map<string, Record<Port, WallPort>>()
  for (const [i, wall] of walls.entries()) {
    ports.set(wall.id, {
      start: { wall, port: 'start', order: 2 * i },
      end: { wall, port: 'end', order: 2 * i + 1 },
      through: { wall, port: 'through', order: 2 * walls.length + i },
    })
  }
  return ports
}

export function compareLinks(a: PortLink, b: PortLink) {
  if (a.port !== b.port) return a.port < b.port ? -1 : 1
  if (a.target !== b.target) return a.target < b.target ? -1 : 1
  return a.targetPort === b.targetPort ? 0 : a.targetPort < b.targetPort ? -1 : 1
}

export function encodeWallJunctions(
  walls: readonly WallNode[],
  junctions: readonly Junction[],
  maxPairs: number,
) {
  let pairs = 0
  for (const { connectedWalls } of junctions) {
    let ends = 0
    for (const { endType } of connectedWalls) if (endType !== 'passthrough') ends++
    pairs += (ends * (ends - 1)) / 2 + ends * (connectedWalls.length - ends)
  }
  if (!Number.isSafeInteger(pairs) || !(pairs <= maxPairs)) {
    throw RangeError(`Wall joins require ${pairs} pairs`)
  }

  const links = new Map<string, PortLink[]>()
  for (const wall of walls) links.set(wall.id, [])
  for (const { connectedWalls } of junctions) {
    for (const [i, { wall, endType: port }] of connectedWalls.entries()) {
      if (port === 'passthrough') break
      for (let j = i + 1; j < connectedWalls.length; j++) {
        const other = connectedWalls[j]!
        const target = other.wall.id
        const targetPort = other.endType === 'passthrough' ? 'through' : other.endType
        links.get(wall.id)!.push({ port, target, targetPort, mode: 'linked' })
        links
          .get(target)!
          .push({ port: targetPort, target: wall.id, targetPort: port, mode: 'linked' })
      }
    }
  }
  for (const row of links.values()) row.sort(compareLinks)
  return links
}

/** Legacy collection only. Supply all native walls in the owning level's child order. */
export function deriveWallLinks(walls: readonly WallNode[], maxPairs = Number.MAX_SAFE_INTEGER) {
  checkLevel(walls)
  return encodeWallJunctions(walls, [...findJunctions(walls).values()], maxPairs)
}

/** Walls stand where no one join can hold them all. */
export class WallJoinError extends Error {}

function withinMillimetre(min: number, max: number) {
  return max - min <= 0.001 + Number.EPSILON * Math.max(Math.abs(min), Math.abs(max))
}

export function wallJunction(
  members: WallPort[],
  projection?: { retainThrough?: string },
): Junction | undefined {
  members.sort((a, b) => a.order - b.order)
  const first = members[0]
  if (!first || first.port === 'through') return
  const [x, y] = first.wall[first.port]
  const meetingPoint = { x, y }
  let minX = x,
    maxX = x,
    minY = y,
    maxY = y
  const ends = new Set<string>()
  const connectedWalls: Junction['connectedWalls'] = []
  for (const { wall, port } of members) {
    if (port === 'through') {
      if (ends.has(wall.id)) throw Error('Wall cannot pass through its own junction')
      if (!pointOnWallSegment(meetingPoint, wall)) {
        if (projection && projection.retainThrough !== wall.id) continue
        throw Error(
          'The junction must stay on the wall it meets. Move the junction or detach the end first.',
        )
      }
      connectedWalls.push({ wall, endType: 'passthrough' })
    } else {
      const [px, py] = wall[port]
      minX = Math.min(minX, px)
      maxX = Math.max(maxX, px)
      minY = Math.min(minY, py)
      maxY = Math.max(maxY, py)
      ends.add(wall.id)
      connectedWalls.push({ wall, endType: port })
    }
  }
  if (!(withinMillimetre(minX, maxX) && withinMillimetre(minY, maxY))) {
    throw new WallJoinError('Wall ends span more than 1 mm on an axis')
  }
  if (connectedWalls.length >= 2) return { meetingPoint, connectedWalls }
}

/** One immutable level revision. Only linked ends seed groups. A through port can serve many taps. */
export function readWallJoins(walls: readonly WallNode[], links: WallLinks): WallJoinIndex {
  const ports = levelPorts(walls)
  const rows = new Map<WallPort, Set<WallPort>>()
  for (const [id, linksForWall] of links) {
    const owner = ports.get(id)
    if (!owner) throw Error('Unknown wall link owner')
    let previous: PortLink | undefined
    for (const link of linksForWall) {
      const { port, target, targetPort, mode } = link
      const other = ports.get(target)
      if (
        !other ||
        !isPort(port) ||
        !isPort(targetPort) ||
        mode !== 'linked' ||
        (port === 'through' && targetPort === 'through') ||
        (id === target && (port === targetPort || port === 'through' || targetPort === 'through'))
      ) {
        throw Error('Invalid wall link')
      }
      if (previous && compareLinks(previous, link) >= 0)
        throw Error('Unsorted or duplicate wall links')
      previous = link
      const local = owner[port]
      let row = rows.get(local)
      if (!row) {
        row = new Set()
        rows.set(local, row)
      }
      row.add(other[targetPort])
    }
  }
  for (const [source, row] of rows) {
    for (const target of row) {
      if (!rows.get(target)?.has(source)) throw Error('Missing reciprocal wall link')
    }
  }

  const junctions: Junction[] = []
  const byEnd = new Map<WallPort, Junction>()
  const byThrough = new Map<string, Junction[]>()
  for (const { start, end } of ports.values()) {
    for (const seed of [start, end]) {
      const neighbours = rows.get(seed)
      if (!neighbours || byEnd.has(seed)) continue
      const members = [seed, ...neighbours]
      for (const member of members) {
        if (member.port === 'through') continue
        const row = rows.get(member)!
        if (row.size !== neighbours.size || members.some((p) => p !== member && !row.has(p))) {
          throw Error('Inconsistent wall junction membership')
        }
      }
      const junction = wallJunction(members)!
      junctions.push(junction)
      for (const member of members) {
        if (member.port !== 'through') byEnd.set(member, junction)
        else {
          const id = member.wall.id
          const taps = byThrough.get(id)
          if (taps) taps.push(junction)
          else byThrough.set(id, [junction])
        }
      }
    }
  }

  const atEnd = (id: string, end: End) => {
    const port = ports.get(id)?.[end]
    return port && byEnd.get(port)
  }
  const cache = new Map<number, WallJoinMiters>()
  return {
    walls,
    links: new Map(walls.map(({ id }) => [id, links.get(id) ?? []])),
    junctions,
    atEnd,
    taps: (id) => byThrough.get(id) ?? [],
    solve(facePadding = 0) {
      const cached = cache.get(facePadding)
      if (cached) return cached
      const junctionData = new Map<Junction, WallIntersections>()
      for (const junction of junctions) {
        junctionData.set(junction, calculateJunctionIntersections(junction, facePadding))
      }
      const data: WallJoinMiters = {
        junctionData,
        intersectionsAt(id, end) {
          const junction = atEnd(id, end)
          return junction && junctionData.get(junction)!.get(id)
        },
      }
      cache.set(facePadding, data)
      return data
    },
  }
}

// A revision can replace the level or a neighbouring record without changing the
// other junctions. Retain their individual solutions, including the treatment offset.
const solved = new WeakMap<
  WallNode,
  Map<string, Map<number, { inputs: unknown[]; result: WallIntersections }>>
>()
function solveMembers(junction: Junction, padding: number) {
  const first = junction.connectedWalls[0]!
  let ends = solved.get(first.wall)
  if (!ends) {
    ends = new Map()
    solved.set(first.wall, ends)
  }
  let cache = ends.get(first.endType)
  if (!cache) {
    cache = new Map()
    ends.set(first.endType, cache)
  }
  const inputs = junction.connectedWalls.flatMap(({ wall, endType }) => [
    wall.id,
    endType,
    ...wall.start,
    ...wall.end,
    wall.thickness,
    wall.curveOffset,
    wall.justification,
    wall.frontSide,
    wall.backSide,
  ])
  const old = cache.get(padding)
  if (
    old &&
    old.inputs.length === inputs.length &&
    inputs.every((value, i) => value === old.inputs[i])
  )
    return old.result
  const result = calculateJunctionIntersections(junction, padding)
  if (cache.size >= 16) cache.clear()
  cache.set(padding, { inputs, result })
  return result
}

// Several consumers read the same ordered document projection in a single
// revision. Retain one immutable projection per first wall. Mutable previews
// still take the scalar-checked junction path.
const projections = new WeakMap<
  WallNode,
  { walls: WallNode[]; padding: number; data: WallMiterData }
>()
function frozenPath(wall: WallNode) {
  return (
    Object.isFrozen(wall) &&
    Object.isFrozen(wall.start) &&
    Object.isFrozen(wall.end) &&
    Object.isFrozen(wall.links) &&
    (!wall.links || wall.links.every(Object.isFrozen))
  )
}

/** Render a projection, which may omit hidden walls or overlay a moving end.
 * Only unversioned paths (fences, legacy migration and isolated drafts) infer joints. */
export function calculateWallMiters(walls: WallNode[], padding = 0): WallMiterData {
  if (!walls.some((w) => Array.isArray(w.links))) return calculateLevelMiters(walls, padding)
  const first = walls[0]!
  const cached = projections.get(first)
  if (
    cached &&
    cached.padding === padding &&
    cached.walls.length === walls.length &&
    walls.every((w, i) => w === cached.walls[i])
  )
    return cached.data
  const endKeys = new Map<string, string>()
  const data: WallMiterData = { endKeys, junctions: new Map(), junctionData: new Map() }
  const lookup = new Map(walls.map((wall, i) => [wall.id as string, { wall, i }]))
  for (const [i, wall] of walls.entries()) {
    if (!wall.links?.length) continue
    for (const end of ['start', 'end'] as const) {
      const key = wallEndKey(wall.id, end)
      if (endKeys.has(key)) continue
      const members: WallPort[] = [{ wall, port: end, order: 2 * i + Number(end === 'end') }]
      for (const link of wall.links) {
        if (link.port !== end || !isPort(link.targetPort)) continue
        const peer = lookup.get(link.target)
        if (!peer || wall.parentId !== peer.wall.parentId) continue
        const port = link.targetPort
        if (
          port !== 'through' &&
          !wall[end].every((v, axis) =>
            withinMillimetre(
              Math.min(v, peer.wall[port][axis]!),
              Math.max(v, peer.wall[port][axis]!),
            ),
          )
        )
          continue
        members.push({
          wall: peer.wall,
          port,
          order:
            port === 'through' ? 2 * walls.length + peer.i : 2 * peer.i + Number(port === 'end'),
        })
      }
      const junction = wallJunction(members, {})
      if (!junction) continue
      for (const member of junction.connectedWalls)
        if (member.endType !== 'passthrough')
          endKeys.set(wallEndKey(member.wall.id, member.endType), key)
      data.junctions.set(key, junction)
      data.junctionData.set(key, solveMembers(junction, padding))
    }
  }
  if (walls.every(frozenPath)) projections.set(first, { walls: walls.slice(), padding, data })
  return data
}
