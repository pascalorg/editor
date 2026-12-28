import { getDoorOpeningSize } from '../lib/door-opening'
import { openingHostFacing } from '../lib/opening-casing'
import { getOpeningFloorTarget, wallSupportForNodes } from '../lib/opening-floor-datum'
import { roofSegmentPlace, turned } from '../node-behaviors/roof-segment-surfaces'
import { surfaceHostOf, type UndersideFace } from '../registry/surface-host'
import { hasNativeTrait, isNativeRoof, isNativeWall } from '../schema/element-base-kinds'
import type { DoorNode } from '../schema/nodes/door'
import type { RoofSegmentNode } from '../schema/nodes/roof-segment'
import type { WallNode, WallTopProfilePoint } from '../schema/nodes/wall'
import type { WindowNode } from '../schema/nodes/window'
import type { AnyNode } from '../schema/types'
import { coveredStoreyId, roofsOver } from '../services/roof-level'
import { getLevelElevations, getWallTopOver } from '../services/storey'
import { attachedWalls } from '../systems/roof/roof-plate'
import { pointInPolygon, pointOnPolygonBoundary } from '../systems/slab/slab-support'
import { isCurvedWall } from '../systems/wall/wall-curve'
import {
  asFollower,
  MIN_WALL_END_HEIGHT,
  raisedLine,
  type WallFollower,
  type WallTopFields,
  wallTopShape,
} from '../systems/wall/wall-top'
import type { IntentGet } from './derived'
import { ancestorOfKind } from './resolver'

type Nodes = Readonly<Record<string, AnyNode>>
type Elevations = ReturnType<typeof getLevelElevations>
type Point = readonly [number, number]
type Opening = DoorNode | WindowNode

const round6 = (value: number) => Math.round(value * 1e6) / 1e6

const covers = ({ outline }: UndersideFace, x: number, z: number) =>
  pointInPolygon(x, z, outline) || pointOnPolygonBoundary(x, z, outline)

/**
 * The roof's underside over the straight line from `a` to `b`: `[s, height]` at every place from 0
 * to 1 where it turns, two at one place where it jumps. Past the end of a ridge that it crosses it is
 * under what the roof would be there; past the roof elsewhere it stays level, and wholly beside it
 * has none.
 */
function roofOverLine(all: UndersideFace[], a: Point, b: Point): [number, number][] {
  const [dx, dz] = [b[0] - a[0], b[1] - a[1]]
  const faces = all.filter(
    ({ past }) =>
      !past || Math.abs(dx * past.along[0] + dz * past.along[1]) * Math.SQRT2 < Math.hypot(dx, dz),
  )
  const point = (s: number): [number, number] => [
    a[0] + (b[0] - a[0]) * s,
    a[1] + (b[1] - a[1]) * s,
  ]
  const turns = [0, 1]
  for (const { outline } of faces)
    outline.forEach((from, i) => {
      const to = outline[(i + 1) % outline.length]!
      const [ex, ez] = [to[0] - from[0], to[1] - from[1]]
      const side = (p: Point) => (p[0] - from[0]) * ez - (p[1] - from[1]) * ex
      const s = side(a) / (side(a) - side(b))
      if (s > 0 && s < 1) turns.push(s)
    })
  turns.sort((left, right) => left - right)
  const line: [number, number][] = []
  for (let i = 1; i < turns.length; i++) {
    const [from, to] = [turns[i - 1]!, turns[i]!]
    if (to - from < 1e-7) continue
    const [x, z] = point((from + to) / 2)
    const here = faces.filter((face) => covers(face, x, z))
    // Under the roof itself before any end of it, and past the nearest of its ends.
    const away = here.map(({ past }) =>
      past ? (x - past.from[0]) * past.along[0] + (z - past.from[1]) * past.along[1] : -1,
    )
    const nearest = Math.min(...away) + 1e-6
    const over = here
      .filter((_, i) => away[i]! <= nearest)
      .map((face) => [face.at(...point(from)), face.at(...point(to))] as const)
    if (!over.length) continue
    // Where one face rises over another between the two.
    const stops = [0, 1]
    for (const [i, p] of over.entries())
      for (const q of over.slice(i + 1)) {
        const s = (p[0] - q[0]) / (p[0] - q[0] - p[1] + q[1])
        if (s > 0 && s < 1) stops.push(s)
      }
    for (const s of stops.sort((left, right) => left - right))
      line.push([
        from + (to - from) * s,
        Math.max(...over.map(([start, end]) => start + (end - start) * s)),
      ])
  }
  return line.length ? [[0, line[0]![1]], ...line, [1, line.at(-1)![1]]] : []
}

/** The length (m) a wall's top takes to climb where the roof over it jumps. */
const JUMP = 1e-3

/** A roof's underside from `start` to `end`, in the building's heights; empty where there is none. */
function roofOver(
  { start, end }: { start: Point; end: Point },
  target: AnyNode,
  elevations: Elevations,
  get: IntentGet,
): WallTopProfilePoint[] {
  const faces = surfaceHostOf(target)?.underside?.(target, get) ?? []
  const baseY = elevations.get(ancestorOfKind(get, target, 'level') ?? '')?.baseY ?? 0
  const jump = JUMP / Math.max(Math.hypot(end[0] - start[0], end[1] - start[1]), JUMP)
  const line: WallTopProfilePoint[] = []
  for (const [t, over] of roofOverLine(faces, start, end)) {
    const height = baseY + over
    const last = line.at(-1)
    if (!last || t - last.t > 1e-6) line.push({ t, height })
    else if (Math.abs(height - last.height) > 1e-4) {
      // The wall stays under the lower side: it climbs after the jump, or comes down before it.
      const up = height > last.height
      if (up ? t + jump >= 1 : last.t <= jump) last.height = height
      else if (up) line.push({ t: t + jump, height })
      else {
        last.t -= jump
        line.push({ t, height })
      }
    }
  }
  return line
}

/** Whether a roof itself is over a wall, not only where a ridge of it would go on. */
export const isUnderRoof = (wall: WallNode, roof: AnyNode, nodes: Nodes): boolean => {
  const faces = surfaceHostOf(roof)?.underside?.(roof, (id) => nodes[id]) ?? []
  return (
    roofOverLine(
      faces.filter(({ past }) => !past),
      wall.start,
      wall.end,
    ).length > 0
  )
}

/** The underside of a roof along a wall, in the building's heights; empty where none can be followed. */
export function roofOverWall(
  wall: WallFollower,
  roofId: string,
  nodes: Nodes,
  elevations: Elevations,
): WallTopProfilePoint[] {
  const roof = nodes[roofId]
  return roof && !isCurvedWall(wall) ? roofOver(wall, roof, elevations, (id) => nodes[id]) : []
}

/** Whether a node's top is attached to a roof. */
export const underRoof = (node: AnyNode | undefined): node is WallNode & { top: object } =>
  isNativeWall(node) && node.top?.feature === 'underside'

/**
 * The top a wall attached to a roof has in this scene: the one answer to how high and in what shape
 * it stands, whatever is stored on it. Undefined where no roof is over it any more, for a curved
 * wall and for any other node.
 */
export function wallUnderRoof(
  node: AnyNode | undefined,
  nodes: Nodes,
  elevations: Elevations = getLevelElevations(nodes),
  base?: number,
): WallTopFields | undefined {
  if (!underRoof(node)) return undefined
  const wall = asFollower(node)
  const foot =
    (elevations.get(ancestorOfKind((id) => nodes[id], node, 'level') ?? '')?.baseY ?? 0) +
    (base ?? wallSupportForNodes(wall, nodes).elevation)
  const line = roofOverWall(wall, node.top.target, nodes, elevations).map(({ t, height }) => ({
    t: round6(t),
    height: round6(height + node.top.offset - foot),
  }))
  // A roof brought under the wall's foot leaves the lowest wall there can be.
  return line.length ? wallTopShape(raisedLine(line, MIN_WALL_END_HEIGHT)) : undefined
}

/** How near (m) a wall comes to a roof's underside where it stands in for the roof's own wall. */
const FILLS = 0.01

const fills = (wall: AnyNode | undefined, roofId: string) =>
  underRoof(wall) && wall.top.target === roofId && wall.top.offset >= -FILLS

/** The sides of a segment that a straight line in the building's plan runs along, in its frame. */
function sidesAlong(segment: RoofSegmentNode, line: { start: Point; end: Point }, get: IntentGet) {
  const place = roofSegmentPlace(segment, get)
  const reach = Math.max(segment.wallThickness, 0.01)
  const local = ([x, z]: Point) => turned(x - place.x, z - place.z, -place.yaw)
  const [a, b] = [local(line.start), local(line.end)]
  return ([0, 1] as const).flatMap((across) =>
    [-1, 1].flatMap((side) => {
      const at = (side * (across ? segment.depth : segment.width)) / 2
      if (Math.max(Math.abs(a[across] - at), Math.abs(b[across] - at)) > reach) return []
      const ends = [a[1 - across]!, b[1 - across]!].sort((p, q) => p - q) as [number, number]
      return [{ axis: across ? ('z' as const) : ('x' as const), at, from: ends[0], to: ends[1] }]
    }),
  )
}

/** The stretches of a segment's own walls whose place a wall attached to its roof fills. */
export function roofWallsFilled(segment: RoofSegmentNode, nodes: Nodes) {
  const roof = nodes[segment.parentId ?? '']
  if (!isNativeRoof(roof)) return []
  return [...new Set([roof.parentId, coveredStoreyId(nodes, roof)])]
    .flatMap((id) => attachedWalls(roof, nodes, id ?? ''))
    .filter((wall) => fills(wall, roof.id))
    .flatMap((wall) => sidesAlong(segment, wall, (id) => nodes[id]))
}

/** Where a door or window is in its wall: along it, and in height over the wall's level. */
function openingSpan(wall: WallNode, opening: Opening, nodes: Nodes) {
  const size = getDoorOpeningSize(opening as DoorNode)
  const centre = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
  const bottom =
    getOpeningFloorTarget(wall, opening, nodes) + opening.position[1] - opening.height / 2
  const half = size.width / 2
  return { left: centre - half, right: centre + half, bottom, top: bottom + size.height }
}

/** How far a door or window stands over the top of its wall; without a wall it stands over none. */
function overWallTop(id: string, nodes: Nodes): number {
  const opening = nodes[id] as Opening | undefined
  const wall = nodes[opening?.parentId ?? '']
  if (!opening || !isNativeWall(wall)) return Number.NEGATIVE_INFINITY
  const { left, right, top } = openingSpan(wall, opening, nodes)
  const { elevation } = wallSupportForNodes(wall, nodes)
  return top - getWallTopOver(wall, wall.parentId!, nodes, elevation, left, right)
}

/** Whether a roof's own wall stands across a door or window: one whose place no wall fills there. */
function behindRoofWall(id: string, nodes: Nodes): boolean {
  const opening = nodes[id] as Opening | undefined
  const wall = nodes[opening?.parentId ?? '']
  if (!opening || !isNativeWall(wall) || isCurvedWall(wall)) return false
  const get: IntentGet = (key) => nodes[key]
  const elevations = getLevelElevations(nodes)
  const baseOf = (level: string | null) => elevations.get(level ?? '')?.baseY ?? 0
  const { left, right, top } = openingSpan(wall, opening, nodes)
  const length = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
  const at = (x: number): Point => [
    wall.start[0] + ((wall.end[0] - wall.start[0]) * x) / length,
    wall.start[1] + ((wall.end[1] - wall.start[1]) * x) / length,
  ]
  const span = { start: at(left), end: at(right) }
  return roofsOver(nodes, wall.parentId!).some((roof) =>
    (roof.children as string[]).some((key) => {
      const segment = nodes[key] as RoofSegmentNode | undefined
      if (segment?.parentId !== roof.id || segment.wallShell === 'omit') return false
      const foot = baseOf(roof.parentId) + roofSegmentPlace(segment, get).y
      if (baseOf(wall.parentId) + top <= foot + FILLS) return false
      return sidesAlong(segment, span, get).some(({ axis, at: side, from, to }) => {
        const half = (axis === 'x' ? segment.depth : segment.width) / 2
        const [low, high] = [Math.max(from, -half), Math.min(to, half)]
        const open = roofWallsFilled(segment, nodes)
          .filter((fill) => fill.axis === axis && fill.at === side)
          .reduce(
            (left, fill) => left - Math.max(0, Math.min(high, fill.to) - Math.max(low, fill.from)),
            high - low,
          )
        return open >= FILLS
      })
    }),
  )
}

/**
 * The door or window an edit cuts: one that fitted its wall in every scene of `before` and does not in
 * `after`, being over the top of it or behind the roof's own wall. Asked once, of the settled scene,
 * of every wall whose top is a roof's or was. What was so before holds nobody up.
 */
export function cutOpening(
  before: readonly Nodes[],
  after: Nodes,
  changed: Iterable<string>,
): Opening | null {
  const shaped = (nodes: Nodes, id: string) => {
    const wall = nodes[id]
    return isNativeWall(wall) && !!(underRoof(wall) || wall.topProfile)
  }
  const faults = [(id: string, nodes: Nodes) => overWallTop(id, nodes) > 1e-3, behindRoofWall]
  const seen = new Set<string>()
  for (const id of changed) {
    const node = after[id]
    const wall = hasNativeTrait(node, 'wallCut') ? after[node.parentId ?? ''] : node
    if (!isNativeWall(wall) || ![after, ...before].some((nodes) => shaped(nodes, wall.id))) continue
    for (const own of node === wall ? wall.children : [id]) {
      if (seen.has(own) || !hasNativeTrait(after[own], 'wallCut')) continue
      seen.add(own)
      if (faults.some((cut) => cut(own, after) && !before.some((nodes) => cut(own, nodes))))
        return after[own] as Opening
    }
  }
  return null
}

/** Refuses an edit, an undo or a redo that cuts a door or window, naming it for who asks. */
export function refuseCutOpening(...edit: Parameters<typeof cutOpening>): void {
  const needs = cutOpening(...edit)
  if (needs)
    throw Object.assign(
      new Error(
        `The ${needs.type} "${needs.id}" needs this space in its wall: move or delete it first.`,
      ),
      { code: 'roof_opening_conflict', needs },
    )
}
