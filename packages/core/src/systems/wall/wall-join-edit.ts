import type { WallNode } from '../../schema'
import type { PortLink } from '../../schema/port-link'
import { getWallCurveFrameAt, getWallCurveStationAtPoint, isCurvedWall } from './wall-curve'
import {
  encodeWallJunctions,
  levelPorts,
  readWallJoins,
  WallJoinError,
  type WallJoinIndex,
  type WallLinks,
  type WallPort,
  wallJunction,
} from './wall-joins'
import type { Junction, Point2D } from './wall-mitering'

type End = 'start' | 'end'
type Ports = ReturnType<typeof levelPorts>
type Group = Set<WallPort>
type Projection = (wall: WallNode, port: WallPort['port'], point: Point2D) => WallPort[]

/** Geometry and final child order come from the wall operation. Pieces run from old start to end. */
export type WallJoinEdit = {
  change?:
    | { kind: 'split'; id: string; pieces: readonly string[] }
    | { kind: 'merge'; keep: string; absorb: string }
    | { kind: 'reverse'; id: string }
    | { kind: 'copy'; ids: ReadonlyMap<string, string> }
  release?: readonly (readonly [string, End])[]
  join?: readonly (readonly [string, WallPort['port']])[]
  maxPairs?: number
}

/** Complete wall order and geometry, with whole link rows only for changed or arriving walls. */
export interface WallJoinPatch {
  walls: readonly WallNode[]
  links: WallLinks
}

function requirePorts(ports: Ports, id: string) {
  const result = ports.get(id)
  if (!result) throw Error(`Missing wall ${id}`)
  return result
}

function samePoint(a: WallNode[End], b: WallNode[End]) {
  return a[0] === b[0] && a[1] === b[1]
}

function withinRadius(a: WallNode[End], b: WallNode[End], radius: number) {
  const dx = a[0] - b[0]
  const dy = a[1] - b[1]
  return dx * dx + dy * dy <= radius * radius
}

function chordFraction(wall: WallNode, x: number, y: number) {
  const dx = wall.end[0] - wall.start[0]
  const dy = wall.end[1] - wall.start[1]
  return ((x - wall.start[0]) * dx + (y - wall.start[1]) * dy) / (dx * dx + dy * dy)
}

function splitProjection(
  source: WallNode,
  pieces: ReturnType<typeof requirePorts>[],
  unclaimedCuts: Set<Group>,
): Projection {
  if (
    pieces.length < 2 ||
    new Set(pieces).size !== pieces.length ||
    !samePoint(pieces[0]!.start.wall.start, source.start) ||
    !samePoint(pieces.at(-1)!.end.wall.end, source.end)
  )
    throw Error('Invalid split pieces')

  const cuts = pieces.slice(1).map(({ start }, i) => {
    const { end } = pieces[i]!
    const hit = start.wall.start
    const { point } = getWallCurveFrameAt(source, getWallCurveStationAtPoint(source, hit))
    // A wall already joined there may stand up to a millimetre off the line.
    if (!samePoint(hit, end.wall.end) || Math.hypot(point.x - hit[0], point.y - hit[1]) > 0.001) {
      throw new WallJoinError('Split misses wall')
    }
    return { fraction: chordFraction(source, ...hit), hit, corner: new Set([end, start]) }
  })
  let previous = 0
  for (const cut of cuts) {
    if (!(cut.fraction > previous && cut.fraction < 1)) throw Error('Unordered wall cuts')
    previous = cut.fraction
    unclaimedCuts.add(cut.corner)
  }
  return (_, port, point) => {
    if (port === 'start') return [pieces[0]!.start]
    if (port === 'end') return [pieces.at(-1)!.end]
    const tap: WallNode[End] = [point.x, point.y]
    const t = chordFraction(source, ...tap)
    for (const [i, cut] of cuts.entries()) {
      // Use the division radius at the actual hit. An arc and its chord can share a station.
      if (withinRadius(tap, cut.hit, 0.001)) {
        if (!unclaimedCuts.delete(cut.corner)) throw Error('Multiple independent taps at cut')
        return [...cut.corner]
      }
      if (t < cut.fraction) return [pieces[i]!.through]
    }
    return [pieces.at(-1)!.through]
  }
}

function mergeProjection(
  a: WallNode,
  b: WallNode,
  result: ReturnType<typeof requirePorts>,
): Projection {
  const merged = result.start.wall
  const far = new Map<string, { old: End; next: WallPort }>()
  const seam: WallNode[End][] = []
  for (const wall of [a, b]) {
    if (isCurvedWall(wall)) throw Error('Cannot merge a curved wall')
    for (const end of ['start', 'end'] as const) {
      if (samePoint(wall[end], merged.start)) far.set(wall.id, { old: end, next: result.start })
      else if (samePoint(wall[end], merged.end)) far.set(wall.id, { old: end, next: result.end })
      else seam.push(wall[end])
    }
  }
  if (
    far.size !== 2 ||
    far.get(a.id)!.next === far.get(b.id)!.next ||
    seam.length !== 2 ||
    !withinRadius(seam[0]!, seam[1]!, 1e-6)
  )
    throw Error('Invalid merge seam')
  const joint = seam[0]!
  const t = chordFraction(merged, ...joint)
  const { point } = getWallCurveFrameAt(merged, t)
  if (
    isCurvedWall(merged) ||
    !(t > 0 && t < 1) ||
    Math.hypot(point.x - joint[0], point.y - joint[1]) > 0.001
  ) {
    throw Error('Merge misses the old seam')
  }
  return (wall, port) => {
    const mapped = far.get(wall.id)!
    return [port === mapped.old ? mapped.next : result.through]
  }
}

function projectGroups(before: WallJoinIndex, ports: Ports, change: WallJoinEdit['change']) {
  const groups: Group[] = []
  const unclaimedCuts = new Set<Group>()
  const old = new Map<string, WallNode>(before.walls.map((w) => [w.id, w]))
  const source = (id: string) => {
    const wall = old.get(id)
    if (!wall) throw Error(`Unknown source wall ${id}`)
    return wall
  }
  const changed = new Map<string, Projection>()
  let merged: ReturnType<typeof requirePorts> | undefined
  if (change?.kind === 'split') {
    const pieces = change.pieces.map((id) => requirePorts(ports, id))
    if (
      change.pieces.some((id) => id !== change.id && old.has(id)) ||
      (ports.has(change.id) && !change.pieces.includes(change.id))
    )
      throw Error('Split id collision')
    changed.set(change.id, splitProjection(source(change.id), pieces, unclaimedCuts))
  } else if (change?.kind === 'merge') {
    if (ports.has(change.absorb)) throw Error('Absorbed wall still present')
    merged = requirePorts(ports, change.keep)
    const map = mergeProjection(source(change.keep), source(change.absorb), merged)
    changed.set(change.keep, map)
    changed.set(change.absorb, map)
  } else if (change?.kind === 'reverse') {
    const wall = source(change.id)
    const reversed = requirePorts(ports, wall.id)
    changed.set(wall.id, (_, port) => [
      port === 'start' ? reversed.end : port === 'end' ? reversed.start : reversed.through,
    ])
  } else if (change?.kind === 'copy') {
    const copies = new Set<string>()
    for (const [id, copy] of change.ids) {
      source(id)
      if (!ports.has(copy) || old.has(copy) || copies.has(copy)) throw Error('Invalid wall copy id')
      copies.add(copy)
    }
  }

  for (const junction of before.junctions) {
    const group: Group = new Set()
    const copied: Group = new Set()
    for (const { wall, endType } of junction.connectedWalls) {
      const port = endType === 'passthrough' ? 'through' : endType
      const map = changed.get(wall.id)
      if (map) {
        for (const target of map(wall, port, junction.meetingPoint)) group.add(target)
      } else {
        const retained = ports.get(wall.id)
        if (retained) group.add(retained[port])
      }
      if (change?.kind === 'copy') {
        const id = change.ids.get(wall.id)
        if (id) copied.add(ports.get(id)![port])
      }
    }
    // A short wall can put its far end and the seam in the same junction.
    if (merged && (group.has(merged.start) || group.has(merged.end))) group.delete(merged.through)
    if (group.size) groups.push(group)
    if (copied.size) groups.push(copied)
  }
  groups.push(...unclaimedCuts)
  return groups
}

function changedRows(
  walls: readonly WallNode[],
  previous: WallLinks,
  next: WallLinks,
): WallJoinPatch {
  const links = new Map<string, readonly PortLink[]>()
  for (const { id } of walls) {
    const old = previous.get(id)
    const row = next.get(id) ?? []
    if (
      old?.length === row.length &&
      row.every(
        ({ port, target, targetPort }, i) =>
          old[i]!.port === port && old[i]!.target === target && old[i]!.targetPort === targetPort,
      )
    )
      continue
    links.set(id, row)
  }
  return { walls, links }
}

/** Project only known incidences. A release or a missing participant never triggers a spatial search. */
export function planWallJoinEdit(
  before: WallJoinIndex,
  walls: readonly WallNode[],
  edit: WallJoinEdit = {},
) {
  const ports = levelPorts(walls)
  const groups = projectGroups(before, ports, edit.change)
  for (const [id, end] of edit.release ?? []) {
    const released = requirePorts(ports, id)[end]
    for (const group of groups) group.delete(released)
  }
  const joining: Group = new Set()
  let snap: WallNode[End] | undefined
  for (const [id, port] of edit.join ?? []) {
    const target = requirePorts(ports, id)[port]
    if (port === 'through') {
      if (isCurvedWall(target.wall)) throw Error('Split a curve at the hit before joining')
    } else {
      const point = target.wall[port]
      if (snap && !samePoint(snap, point)) throw Error('New wall ends must snap exactly')
      snap = point
      const index = groups.findIndex((group) => group.has(target))
      if (index >= 0) for (const member of groups.splice(index, 1)[0]!) joining.add(member)
    }
    joining.add(target)
  }

  const junctions: Junction[] = []
  if (edit.join) {
    const joined = wallJunction([...joining])
    if (!joined) throw Error('Invalid requested join')
    junctions.push(joined)
  }
  for (const group of groups) {
    const junction = wallJunction([...group], {
      retainThrough: edit.change?.kind === 'merge' ? edit.change.keep : undefined,
    })
    if (junction) junctions.push(junction)
  }
  const links = encodeWallJunctions(walls, junctions, edit.maxPairs ?? Number.MAX_SAFE_INTEGER)
  return {
    forward: changedRows(walls, before.links, links),
    inverse: changedRows(before.walls, links, before.links),
  }
}

export function applyWallJoinPatch(before: WallJoinIndex, patch: WallJoinPatch) {
  const links = new Map<string, readonly PortLink[]>()
  for (const { id } of patch.walls) links.set(id, patch.links.get(id) ?? before.links.get(id) ?? [])
  return readWallJoins(patch.walls, links)
}
