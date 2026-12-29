import {
  type AnyNode,
  cutsHost,
  editRecord,
  GROUND,
  nodeRegistry,
  openingHostPlanDistance,
  type PlacedDefinition,
  type Surface,
  standsOnGround,
  surfaceLinks,
  surfaceMeets,
  surfaceOf,
  surfacesOf,
} from '@pascal-app/core'
import { drawnPoints } from './drawing-translation'
import { isUnplaced } from './placement-metadata'
import { heldBy, needsOf, type Picked, sameClass, unheld } from './placement-pick'
import { authoredPlacementPoint } from './placement-presentation'
import { footprintSize, heldOnFace, insideOutline, type SurfacePoint } from './placement-room'
import {
  along,
  dot,
  less,
  meetPlane,
  type Nodes,
  type Point,
  poseOf,
  toLocal,
  toWorld,
  turnedIn,
  turnedOut,
} from './placement-scene'
import { onward } from './placement-snap'

/** What the pointer is on, in the authored world, and the ray of the view that put it there. */
export type Pointer = {
  world: Point
  ray?: { origin: Point; direction: Point }
  plan: boolean
  /** The nearest node it is on, whether or not that takes anything. */
  over?: string
  /** Alt: nothing takes it off the pointer. */
  free?: boolean
}

/** How far past a face the pointer has clearly left it. */
const CLEAR = 0.1
/** Less than this is no movement. */
const STILL = 1e-6
/** The plan shows a face as a line, which the pointer never keeps to. */
const CLEAR_IN_PLAN = 0.5
/** This far across what it is in, the plan's pointer means the other side. */
const OTHER_SIDE = 0.25

/** Where a node stands, in the authored world. */
export function placeOf(node: AnyNode, nodes: Nodes): Point {
  const scene = nodes[node.id] === node ? nodes : editRecord(nodes)
  if (scene !== nodes) (scene as Record<string, AnyNode>)[node.id] = node
  if ('position' in node) return toWorld([0, 0, 0], node.id, scene)
  // Drawn off its origin, it stands at the middle of what is drawn.
  const drawn = drawnPoints(node)
  const middle = drawn
    ? drawn.reduce<Point>(
        ([x, y, z], at) => [x + at[0]! / drawn.length, y, z + at.at(-1)! / drawn.length],
        [0, 0, 0],
      )
    : nodeRegistry.forNode(node)?.capabilities?.dragBounds?.(node, nodes).center
  return toWorld(middle ?? [0, 0, 0], node.id, scene)
}

/** A surface of a host, a place on it, and how far off it. */
type Face = { host: AnyNode; surface: Surface; at: SurfacePoint; off: number }

/** The face a node is on: of what it is bound to, cut into, stands in, or the ground it is on. */
export function faceOf(
  node: AnyNode,
  definition: PlacedDefinition | undefined,
  nodes: Nodes,
): Face | undefined {
  const get = (id: string) => nodes[id]
  const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  const host = heldBy(node, nodes)
  if (!host) return
  if (binding) {
    const surface = surfaceOf(host, binding.feature, get)
    return surface && { host, surface, at: { u: binding.u, v: binding.v }, off: 0 }
  }
  const needs = needsOf(node, definition, nodes)
  const surfaces = surfacesOf(host, get)
  const linked = ({ id }: Surface) =>
    Object.entries(surfaceLinks(host, id)).every(
      ([field, value]) => (node as Record<string, unknown>)[field] === value,
    )
  const point = toLocal(placeOf(node, nodes), host.id, nodes)
  // Of several boards, the one it stands on.
  const away = (surface: Surface) => Math.abs(surface.at(point).offset)
  const surface =
    surfaces.find(({ endless }) => endless) ??
    surfaces
      .filter((surface) => surfaceMeets(surface, needs) && (!cutsHost(needs) || linked(surface)))
      .reduce<Surface | undefined>((a, b) => (a && away(a) <= away(b) ? a : b), undefined)
  if (!surface) return
  if (cutsHost(needs) && 'position' in node && Array.isArray(node.position))
    return { host, surface, at: { u: node.position[0], v: node.position[1] }, off: 0 }
  const { offset, ...at } = surface.at(point)
  return { host, surface, at, off: offset }
}

/** Where the pointer is on the plane of a face, `lift` above it, in the host's frame. */
function meet(
  { host, surface, at, off }: Face,
  { world, ray, plan }: Pointer,
  lift: number,
  nodes: Nodes,
): { point: Point; distance: number } | null {
  const face = surface.frame(at.u, at.v)
  if (!ray) {
    const point = toLocal(world, host.id, nodes)
    // The plan tells no height.
    return { point: plan ? [point[0], face.position[1], point[2]] : point, distance: 0 }
  }
  const origin = toLocal(authoredPlacementPoint(ray.origin, host.id, nodes), host.id, nodes)
  const direction = turnedIn(ray.direction, host.id, nodes)
  // A line has no plane of its own: the one across the view.
  const normal =
    surface.dim === 'curve'
      ? along(direction, face.axes[0], -dot(direction, face.axes[0]))
      : face.axes[1]
  return meetPlane({ origin, direction }, along(face.position, normal, off + lift), normal)
}

const halfSize = (node: AnyNode, nodes: Nodes): SurfacePoint => {
  const print = nodeRegistry.forNode(node)?.capabilities?.alignmentFootprint?.(node)
  if (print?.shape === 'aabb')
    return {
      u: Math.max(-print.minX, print.maxX),
      v: Math.max(-print.minZ, print.maxZ),
    }
  const [width, height, depth] = print?.dimensions ?? footprintSize(node, nodes)
  if (width) return { u: width / 2, v: Math.max(height!, depth!) / 2 }
  const { width: w = 0, height: h = 0 } = node as { width?: number; height?: number }
  return { u: w / 2, v: h / 2 }
}

/**
 * The face a ray meets through what is in hand, which may have cut it: a hole that comes and goes
 * with the node never takes the pointer off its host. Null beside the node.
 */
export function throughNode(
  node: AnyNode,
  definition: PlacedDefinition,
  ray: NonNullable<Pointer['ray']>,
  nodes: Nodes,
): { host: AnyNode; world: Point; normal: Point; distance: number } | null {
  const held = faceOf(node, definition, nodes)
  // Nothing cuts a line, or a top it stands on.
  if (!held || held.surface.dim === 'curve' || held.surface.facing === 'up') return null
  const { host } = held
  const middle = held.surface.frame(held.at.u, held.at.v).position
  const half = halfSize(node, nodes)
  const turn = 'rotation' in node && typeof node.rotation === 'number' ? node.rotation : 0
  let nearest: ReturnType<typeof throughNode> = null
  for (const surface of surfacesOf(host, (id) => nodes[id])) {
    if (surface.dim === 'curve' || surface.facing !== held.surface.facing) continue
    const { offset: _, ...at } = surface.at(middle)
    const met = meet({ host, surface, at, off: 0 }, { world: middle, ray, plan: false }, 0, nodes)
    if (!met || met.distance >= (nearest?.distance ?? Number.POSITIVE_INFINITY)) continue
    const face = surface.frame(at.u, at.v)
    const world = toWorld(met.point, host.id, nodes)
    const normal = turnedOut(face.axes[1], host.id, nodes)
    if (dot(normal, ray.direction) >= 0 || !surface.over(met.point)) continue
    const now = surface.at(met.point)
    const [u, v] = [now.u - at.u, now.v - at.v]
    const [x, y] = [
      u * Math.cos(turn) - v * Math.sin(turn),
      u * Math.sin(turn) + v * Math.cos(turn),
    ]
    if (Math.abs(x) > half.u + CLEAR || Math.abs(y) > half.v + CLEAR) continue
    nearest = { host, world, normal, distance: met.distance }
  }
  return nearest
}

/** This far past the end of a face, or of where it was taken on it, a node has left it. */
const LEAVES = 0.5

/** Whether a point of a host has clearly left a face of it. */
function leaves(
  { host, surface }: Face,
  point: Point,
  plan: boolean,
  taken?: SurfacePoint,
): boolean {
  const { u, v, offset } = unheld(surface, point)
  if (surface.facing === 'slope') return !surface.over(point)
  const boundary = surface.boundary()
  if (boundary.length < 3) return openingHostPlanDistance(host, point) > CLEAR_IN_PLAN
  if (surface.facing !== 'side')
    // Off a top in plan it is refused, and stays in hand.
    return (
      !surface.over(point) ||
      (!plan && (!taken || insideOutline(surface, taken)) && !insideOutline(surface, { u, v }))
    )
  const beyond = (value: number, axis: 'u' | 'v') => {
    const all = (taken ? [...boundary, taken] : boundary).map((at) => at[axis])
    return value < Math.min(...all) - LEAVES || value > Math.max(...all) + LEAVES
  }
  return beyond(u, 'u') || (plan ? Math.abs(offset) > CLEAR_IN_PLAN : beyond(v, 'v'))
}

/** Moved at its own height, no surface takes it: the pointer moves it in plan, Ctrl lifts it. */
export const keepsHeight = (node: AnyNode) =>
  !!nodeRegistry.forNode(node)?.capabilities?.movable?.preserveLevelAndElevation

/** Height on an upright face is measured from the first contact, even on a menu pickup. */
export function gripHeight() {
  let first: number | undefined
  return (height: number) => {
    first ??= height
    return height - first
  }
}

export type Grip = ReturnType<typeof gripOn>

/**
 * A node taken by a point of it. It starts from its place on its host, in the host's own
 * coordinates, and goes as far on that face as the pointer does. The face stays its own, side
 * included, until the pointer clearly leaves it for another that can take the node.
 */
export function gripOn(
  node: AnyNode,
  definition: PlacedDefinition,
  /** Null when it was picked up where this view cannot say: by its middle, then. */
  start: Pointer | null,
  nodes: Nodes,
  /** What is under a point of the floor, in the view the pointer is in. */
  ground: (world: Point, nodes: Nodes, how: { plan: boolean; free: boolean }) => Picked,
) {
  const needs = needsOf(node, definition, nodes)
  const size = footprintSize(node, nodes)
  let face = faceOf(node, definition, nodes)
  const world = (point: Point, host: AnyNode, now: Nodes) => toWorld(point, host.id, now)
  /** How far over the plane of a floor it is that something stands at a point of it. */
  const heightAt = ({ host, surface }: Face, point: Point, now: Nodes) => {
    const under = ground(world(point, host, now), now, { plan: false, free: true })
    const base = under.host && surfaceOf(under.host, under.feature, (id) => now[id])
    const { u, v } = base?.at(under.point) ?? { u: 0, v: 0 }
    const on = base ? world(base.frame(u, v).position, under.host!, now) : under.point
    return surface.at(toLocal(on, host.id, now)).offset
  }
  // Nothing on record is under it: nothing says where else it would come down.
  const keeps = keepsHeight(node)
  let floats = keeps
  if (!keeps && face && sameClass(face.surface, GROUND)) {
    const height = heightAt(face, face.surface.frame(face.at.u, face.at.v).position, nodes)
    // Its own height says it, not where the floor under it lifts it to.
    const { host, surface } = face
    const put = 'position' in node && toWorld(node.position as Point, node.parentId, nodes)
    const { offset } = put ? surface.at(toLocal(put, host.id, nodes)) : { offset: face.off }
    floats = offset > height + 0.05
    face.off = floats ? offset : height
  }
  let lift = 0
  if (face && start?.ray && face.surface.dim !== 'curve') {
    // It is taken by a point of its body, which may be well over the face.
    const { host, surface, at, off } = face
    const { position, axes } = surface.frame(at.u, at.v)
    const direction = turnedIn(start.ray.direction, host.id, nodes)
    const eye = toLocal(authoredPlacementPoint(start.ray.origin, host.id, nodes), host.id, nodes)
    const apart = less(eye, along(position, axes[1], off))
    const facing = dot(direction, axes[1])
    const slant = 1 - facing ** 2
    if (slant > 1e-6)
      lift = Math.max(
        0,
        Math.min(
          size[surface.facing === 'side' ? 2 : 1]!,
          (dot(apart, axes[1]) - dot(apart, direction) * facing) / slant,
        ),
      )
  }
  const met = face && start && meet(face, start, lift, nodes)?.point
  // Seen along the face, there is nothing to follow on it.
  if (start && !met) face = undefined
  const taken = face
  const from = taken && (met ?? taken.surface.frame(taken.at.u, taken.at.v).position)
  const placeOn = ({ surface, off }: Face, { u, v }: SurfacePoint, above = 0): Point => {
    const { position, axes } = surface.frame(u, v)
    return along(position, axes[1], off + above)
  }
  const origin = placeOf(node, nodes)
  /** From the middle of the node to where it was taken, in the world. */
  const offset: Point = !start
    ? [0, 0, 0]
    : taken
      ? less(
          world(met!, taken.host, nodes),
          world(placeOn(taken, taken.at, lift), taken.host, nodes),
        )
      : less(start.world, origin)
  const slackOf = ({ surface }: Face, point: Point, { u, v }: SurfacePoint): SurfacePoint => {
    const at = surface.at(point)
    return { u: at.u - u, v: at.v - v }
  }
  const grasp = taken && met ? slackOf(taken, met, taken.at) : { u: 0, v: 0 }
  let slack = grasp
  let side: Picked['side']
  let behind: string | null | undefined
  const stood = taken && world(placeOn(taken, taken.at), taken.host, nodes)

  const hold = (host: AnyNode, surface: Surface, point: Point, pointer: Pointer, now: Nodes) => {
    const { offset: off, ...at } = surface.at(point)
    face = { host, surface, at, off: surface.endless ? off : 0 }
    const met = meet(face, pointer, lift, now)
    slack = met ? slackOf(face, met.point, at) : { u: 0, v: 0 }
  }
  /** Whether what stands on the floor is pushed into an upright face, not kept before it. */
  const pushedInto = ({ facing, at }: Surface, host: AnyNode, end: Point, now: Nodes) =>
    facing !== 'side' ||
    at(toLocal(origin, host.id, now)).offset > 0 !== at(toLocal(end, host.id, now)).offset > 0
  return {
    offset,
    /** Where it stood, in the authored world. */
    origin,
    /** How high it stood. */
    height: taken?.off ?? 0,
    /**
     * Where the node goes for a pointer over `storey`, `pick` saying what is pointed at: from
     * where it stands as far as the pointer has gone, and `up`. Null is nothing to go by.
     */
    move(
      pointer: Pointer,
      now: Nodes,
      storey: AnyNode | undefined,
      pick: () => Picked | null,
      {
        rests = false,
        up = 0,
        followed = up,
      }: {
        /** The hand has only shaken since the press. */
        rests?: boolean
        up?: number
        /** How much of that the pointer goes along at. */
        followed?: number
      } = {},
    ): Picked | null {
      const get = (id: string) => now[id]
      const first = taken && now[taken.host.id]
      const base = first && surfaceOf(first, taken.surface.id, get)
      const follow = (face: Face) => meet(face, pointer, lift + followed, now)
      const home = base && met && meet({ ...taken, host: first, surface: base }, pointer, lift, now)
      const travel = home ? Math.hypot(...less(home.point, met)) : Number.POSITIVE_INFINITY
      if (base && (rests || (travel < STILL && (!up || followed !== up)))) {
        // Back where it was taken, whatever it passed on the way, it is as it was.
        face = { ...taken, host: first, surface: base }
        slack = grasp
        side = undefined
        // What nothing holds up is not put down on the floor by a turn.
        return floats
          ? { point: world(placeOn(face, taken.at, up), first, now), from: origin, still: !up }
          : { host: first, feature: base.id, point: placeOn(face, taken.at), still: true }
      }
      const host = face && now[face.host.id]
      const surface = host && surfaceOf(host, face!.surface.id, get)
      if (!face || !surface) {
        if (!taken && start && (rests || Math.hypot(...less(pointer.world, start.world)) < STILL))
          return { point: origin, still: true }
        return pick()
      }
      const floor = sameClass(surface, GROUND)
      face = { ...face, host, surface }
      const own = !!taken && host.id === taken.host.id && surface.id === taken.surface.id
      const heldAt = (point: Point): Picked => ({
        host,
        feature: surface.id,
        side,
        point: placeOn(face!, slackOf(face!, point, slack)),
        from: own ? stood : undefined,
      })
      let on = follow(face)
      // A floor rises and falls: the pointer is followed at the height the node comes to.
      for (let i = 0; on && floor && !floats && pointer.ray && i < 16; i++) {
        const off = heightAt(face, heldAt(on.point).point, now)
        if (Math.abs(off - face.off) < 1e-3) break
        face.off = off
        on = follow(face)
      }
      const at = on && slackOf(face, on.point, slack)
      const held = on && heldAt(on.point)
      const middle = on && toLocal(less(world(on.point, host, now), offset), host.id, now)
      if (on && held && pointer.plan && cutsHost(needs)) {
        const across = surface.at(on.point).offset - (met && own ? surface.at(met).offset : 0)
        if (Math.abs(across) > OTHER_SIDE) held.side = across > 0 ? 'front' : 'back'
      }
      if (held && !floor && !leaves(face, middle!, pointer.plan, own ? taken.at : undefined))
        return held
      if (keeps && isUnplaced(node.id)) {
        // Pointed at a run, a copy joins it there: without a ray, at any height. Elsewhere it
        // goes where one points, at its own height.
        const run: Picked | null = pointer.ray ? pick() : { point: pointer.world, joins: true }
        if (run?.joins) return { ...run, height: face.off + up }
        const [x, , z] = pointer.world
        return { point: [x, origin[1] + up, z] }
      }
      if (at && floats) return { point: world(placeOn(face, at, up), host, now), from: origin }
      if (keeps) return null

      const found = pick()
      const other = found?.host && now[found.host.id]
      const next = other && surfaceOf(other, found.feature, get)
      if (floor) {
        const elsewhere = next && !sameClass(next, GROUND) ? other.id : null
        // What is seen behind it from the start is not yet what it is taken to.
        behind = behind === undefined || behind === elsewhere ? elsewhere : null
        const place = held && world(held.point, host, now)
        const stays =
          !elsewhere ||
          (behind && own && travel < Math.max(size[0]!, size[2]!) / 2) ||
          (place && !pushedInto(next!, other!, place, now))
        if (stays) {
          if (!place) return found
          // The plan tells no height: that of what is under it there.
          const y = pointer.plan ? poseOf(storey?.id, now).position[1] : place[1]
          const how = { plan: pointer.plan, free: !!pointer.free }
          return { ...ground([place[0], y, place[2]], now, how), from: origin }
        }
      }
      const grounded = found && !other && !found.unsupported && standsOnGround(needs)
      const same = next?.id === surface.id && next.facing === 'side'
      if (next && !(other.id === host.id && (pointer.plan || same)))
        hold(other, next, found!.point, pointer, now)
      else if (grounded && pointer.plan) return found
      else if (grounded && storey) {
        const under = surfaceOf(storey, undefined, get)
        if (under) hold(storey, under, toLocal(found.point, storey.id, now), pointer, now)
      } else {
        const kept = at && heldOnFace(surface, cutsHost(needs) ? [0, 0] : size, at)
        const back = own ? taken.at : undefined
        return kept && held
          ? {
              ...held,
              beyond: true,
              point: placeOn(face, {
                u: onward(at.u, kept.u, back?.u),
                v: onward(at.v, kept.v, back?.v),
              }),
            }
          : (held ?? found)
      }
      side = found!.side
      return found
    },
  }
}
