import {
  type AnyNode,
  editRecord,
  findLevelAncestorId,
  floorplanLevelNodes,
  hasNoOpeningChart,
  nodeAlignmentAnchors,
  nodeRecordVersion,
  PlanBoundsIndex,
  placementSurfaceHosts,
  polygonBounds,
  queryNodes,
  recordBase,
  relativeSurfaceFrame,
  surfacesOf,
  worldPoses,
} from '@pascal-app/core'
import { frame, transformPoint } from '@pascal-app/core/procedural-items'
import { drawnPoints } from './drawing-translation'
import { nodeWith } from './node-with'

export type Nodes = Readonly<Record<string, AnyNode>>
export type Point = [number, number, number]
type Id = string | null | undefined

/** What is worked out of a scene once, for as long as that scene stays as it is. */
function perScene<T>(make: (nodes: Nodes) => T) {
  const made = new WeakMap<Nodes, { version: number; value: T }>()
  return (nodes: Nodes): T => {
    const version = nodeRecordVersion(nodes)
    const held = made.get(nodes)
    if (held && held.version === version) return held.value
    const value = make(nodes)
    // A plain record can be changed in place.
    if (version !== undefined) made.set(nodes, { version, value })
    return value
  }
}

const posesOf = perScene((nodes) => worldPoses(nodes, { explicitParents: true }))

export const dot = (a: readonly number[], b: readonly number[]) =>
  a.reduce((sum, value, i) => sum + value * b[i]!, 0)
export const less = (point: readonly number[], by: readonly number[]) =>
  point.map((value, i) => value - by[i]!) as Point
export const along = (point: readonly number[], axis: readonly number[], by: number) =>
  point.map((value, i) => value + axis[i]! * by) as Point

/** Where a node is in the authored world; what is not in the scene is at its origin. */
export const poseOf = (id: Id, nodes: Nodes) => (id && posesOf(nodes).pose(id)) || frame([0, 0, 0])
export const toWorld = (point: Point, from: Id, nodes: Nodes) =>
  transformPoint(poseOf(from, nodes), point)
export const toLocal = (point: Point, id: Id, nodes: Nodes): Point =>
  relativeSurfaceFrame(frame(point), poseOf(id, nodes)).position
/** A place in the frame of one node, in that of another. */
export const between = (point: Point, from: Id, to: Id, nodes: Nodes): Point =>
  (from ?? null) === (to ?? null) ? point : toLocal(toWorld(point, from, nodes), to, nodes)
/** A direction of a node's frame in the world, and one of the world in a node's frame. */
export const turnedOut = (way: readonly number[], id: Id, nodes: Nodes) =>
  poseOf(id, nodes).axes.reduce<Point>((sum, axis, i) => along(sum, axis, way[i]!), [0, 0, 0])
export const turnedIn = (way: readonly number[], id: Id, nodes: Nodes) =>
  poseOf(id, nodes).axes.map((axis) => dot(axis, way)) as Point

/** A pointer: along its ray in 3D; at a point in plan, which tells no height. */
export type PlacePointer = { origin: Point; direction: Point } | { at: Point }

/** A pointer in the frame of a pose. */
export const pointerIn = (pointer: PlacePointer, pose: ReturnType<typeof frame>): PlacePointer => {
  const within = (point: Point) => relativeSurfaceFrame(frame(point), pose).position
  return 'at' in pointer
    ? { at: within(pointer.at) }
    : {
        origin: within(pointer.origin),
        direction: pose.axes.map((axis) => dot(axis, pointer.direction)) as Point,
      }
}

/** Where a ray meets the plane through `on`; null along it, and behind the eye. */
export function meetPlane(
  { origin, direction }: { origin: Point; direction: Point },
  on: readonly number[],
  normal: readonly number[],
): { point: Point; distance: number } | null {
  const facing = dot(normal, direction)
  const distance = dot(normal, less(on, origin)) / facing
  return Math.abs(facing) < 1e-6 || distance < 0
    ? null
    : { point: along(origin, direction, distance), distance }
}

/** Where a node and what it holds are in plan, in its parent's frame; null: anywhere. */
function planOf(node: AnyNode, nodes: Nodes) {
  const get = (id: string) => nodes[id]
  const held = 'children' in node ? (node.children as unknown[]) : []
  const parts = [
    ...placementSurfaceHosts(node, get),
    ...held.flatMap((id) => (typeof id === 'string' && nodes[id]) || []),
  ]
  // Nothing says how far a curved wall reaches from its ends.
  if (hasNoOpeningChart(node)) return null
  const points = [
    ...nodeAlignmentAnchors(node, nodes).map(({ x, z }) => [x, z]),
    ...(drawnPoints(node) ?? []).map((point) => [point[0]!, point.at(-1)!]),
  ]
  for (const part of new Set([node, ...parts]))
    for (const surface of surfacesOf(part, get))
      for (const { u, v } of surface.boundary()) {
        const [x, , z] = between(surface.frame(u, v).position, part.id, node.parentId, nodes)
        points.push([x, z])
      }
  return points.length ? polygonBounds(points) : null
}

const plansOf = perScene(() => new Map<string | null, PlanBoundsIndex<string>>())

/**
 * What a parent holds within `reach` of a place in its own plan. Its children are read once for a
 * scene, so what a pointer move costs does not grow with the storey.
 */
export function nearby(parentId: string | null, at: Point, reach: number, nodes: Nodes): AnyNode[] {
  // What is tried out over a scene stands where it did in that scene.
  const scene = recordBase(nodes) ?? nodes
  const plans = plansOf(scene)
  let plan = plans.get(parentId)
  if (!plan) {
    plan = new PlanBoundsIndex()
    plans.set(parentId, plan)
    const anywhere = { minX: -Infinity, maxX: Infinity, minZ: -Infinity, maxZ: Infinity }
    for (const node of queryNodes(scene, { parentId }))
      plan.set(node.id, node.id, planOf(node, scene) ?? anywhere)
  }
  const [x, , z] = at
  return plan
    .query({ minX: x - reach, maxX: x + reach, minZ: z - reach, maxZ: z + reach })
    .flatMap((id) => nodes[id] ?? [])
    .filter((node) => node.visible !== false)
}

const crossingOf = perScene(() => new Map<string, AnyNode[]>())

/** What stands on another storey and is drawn on the plan of this one: a wall as high as both. */
export function crossing(storey: string, nodes: Nodes): AnyNode[] {
  const scene = recordBase(nodes) ?? nodes
  const known = crossingOf(scene)
  const found =
    known.get(storey) ??
    floorplanLevelNodes(scene, storey).filter(({ id }) => findLevelAncestorId(id, scene) !== storey)
  known.set(storey, found)
  return found
}

const floorsOf = perScene(() => new Map<string, number>())

/**
 * How high the floor of a storey is in the frame of a host that goes up through it: where the host
 * would itself stand on that storey. A host of that storey, or of one over it, has its own foot. A
 * height is kept over the floor of the storey worked on, from where it is picked up to where it goes.
 */
export function floorIn(host: AnyNode | undefined, storey: Id, nodes: Nodes): number {
  if (!host) return 0
  const scene = recordBase(nodes) ?? nodes
  const on = findLevelAncestorId(host.id, scene)
  const own = storey && findLevelAncestorId(storey, scene)
  if (!on || !own || poseOf(own, scene).position[1] <= poseOf(on, scene).position[1]) return 0
  const floors = floorsOf(scene)
  const key = `${host.id} ${own}`
  let floor = floors.get(key)
  if (floor === undefined) {
    const there = editRecord(scene) as Record<string, AnyNode>
    there[host.id] = nodeWith(host, { parentId: own, supportSlabId: undefined })
    floor = toLocal(poseOf(host.id, there).position, host.id, scene)[1]
    floors.set(key, floor)
  }
  return floor
}
