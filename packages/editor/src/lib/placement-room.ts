import {
  type AnyNode,
  type AnyNodeId,
  floorPlacedCollides,
  nodeRegistry,
  polygonsOverlap,
  resolveSurfacePlacement,
  type Surface,
  type SurfaceBinding,
  surfaceRegionContainsPoint,
} from '@pascal-app/core'
import { frame, transformPoint } from '@pascal-app/core/procedural-items'
import { type Nodes, nearby, type Point } from './placement-scene'

export type SurfacePoint = { u: number; v: number }

/** How much of a surface a node takes, by the footprint its kind declares. */
export function footprintSize(node: AnyNode, nodes: Nodes): Point {
  const footprint = nodeRegistry.forNode(node)?.capabilities.floorPlaced?.footprint?.(node, {
    nodes,
  })
  return [...(footprint?.dimensions ?? [0, 0, 0])] as Point
}

/**
 * The nearest place to `at` where a shape `size` wide and high stays inside an upright surface: its
 * middle along it, its bottom up it. Null when the surface is too small for it.
 */
export function heldOnFace(
  surface: Surface,
  size: readonly number[],
  at: SurfacePoint,
): SurfacePoint | null {
  const boundary = surface.boundary()
  if (!boundary.length) return at
  const us = boundary.map((point) => point.u)
  const vs = boundary.map((point) => point.v)
  const left = Math.min(...us) + size[0]! / 2
  const right = Math.max(...us) - size[0]! / 2
  const bottom = Math.min(...vs)
  const top = Math.max(...vs) - size[1]!
  if (left > right || bottom > top) return null
  return {
    u: Math.max(left, Math.min(right, at.u)),
    v: Math.max(bottom, Math.min(top, at.v)),
  }
}

/** Whether a place on a surface is inside its outline; true of one that has none. */
export function insideOutline(surface: Surface, { u, v }: SurfacePoint): boolean {
  const points = surface.boundary().map((at) => [at.u, at.v] as [number, number])
  return points.length < 3 || surfaceRegionContainsPoint({ kind: 'polygon', points }, [u, v])
}

/** Longer than the top's long side and wider than its short one, however it is turned. */
export function largerThanTop(
  node: AnyNode,
  host: AnyNode,
  surface: Surface | undefined,
  nodes: Nodes,
): boolean {
  const boundary = surface?.boundary() ?? []
  const extent = (axis: 'u' | 'v') => {
    const all = boundary.map((point) => point[axis])
    return Math.max(...all) - Math.min(...all)
  }
  const [width, , depth] = footprintSize(host, nodes)
  const top = boundary.length ? [extent('u'), extent('v')] : [width, depth]
  const [across, , along] = footprintSize(node, nodes)
  return (
    Math.max(...top) > 0 &&
    Math.max(across, along) > Math.max(...top) + 1e-6 &&
    Math.min(across, along) > Math.min(...top) + 1e-6
  )
}

/** Why what stands on top of `host` cannot: it is not over it, or something it holds is there. */
export function topRefuses(
  node: AnyNode & { position: Point; surfaceBinding?: SurfaceBinding },
  host: AnyNode,
  surface: Surface | undefined,
  nodes: Nodes,
): 'outside' | 'blocked' | null {
  const size = footprintSize(node, nodes)
  const rotation: Point =
    !('rotation' in node) || node.rotation === undefined
      ? [0, 0, 0]
      : Array.isArray(node.rotation)
        ? (node.rotation as Point)
        : [0, node.rotation as number, 0]
  const bounds = nodeRegistry.forNode(node)?.capabilities.dragBounds?.(node, nodes)
  const middle = bounds?.center ?? [0, size[1] / 2, 0]
  if (node.surfaceBinding && surface) {
    // Its middle counts: a model may be drawn off its own origin.
    const { u, v } = node.surfaceBinding
    const stands = frame([...surface.frame(u, v).position], rotation)
    if (!insideOutline(surface, surface.at(transformPoint(stands, middle)))) return 'outside'
  }
  let why: string | undefined
  const placed = resolveSurfacePlacement({
    host,
    childKind: node.type,
    childId: node.id,
    childFootprint: {
      size,
      rotationY: rotation[1],
      rotation,
      localBounds: bounds && {
        min: middle.map((n, i) => n - bounds.size[i]! / 2) as Point,
        max: middle.map((n, i) => n + bounds.size[i]! / 2) as Point,
      },
    },
    hit: { point: node.position, normalWorldY: 1 },
    origin: node.position,
    scene: {
      get: <N extends AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
      nodes: () => nodes,
    },
    onReject: (reason) => (why = reason),
  })
  return placed ? null : why === 'surface-occupied' ? 'blocked' : 'outside'
}

/** How near two things may be and still only touch. */
const APART = 1e-5

/** The box a node keeps others out of, in its parent's frame, by the footprint its kind declares. */
function takenBy(node: AnyNode, nodes: Nodes) {
  const { floorPlaced, dragBounds } = nodeRegistry.forNode(node)?.capabilities ?? {}
  if (!('position' in node) || !floorPlaced || floorPlaced.applies?.(node) === false) return null
  if (!floorPlacedCollides(floorPlaced, node)) return null
  const print = floorPlaced.footprint?.(node, { nodes })
  if (!print) return null
  const [, height] = print.dimensions
  const { rotation } = node as { rotation?: number | Point }
  const yaw = print.rotation?.[1] ?? (Array.isArray(rotation) ? rotation[1] : (rotation ?? 0))
  const at = node.position as Point
  const middle = at[1] + (dragBounds?.(node, nodes)?.center?.[1] ?? height / 2)
  const [halfX, halfZ] = [print.dimensions[0] / 2 - APART, print.dimensions[2] / 2 - APART]
  const stands = frame([...(print.position ?? at)] as Point, [0, yaw, 0])
  return {
    at,
    reach: Math.hypot(halfX, halfZ),
    plan: [
      [-halfX, -halfZ],
      [halfX, -halfZ],
      [halfX, halfZ],
      [-halfX, halfZ],
    ].map((corner) => {
      const [x, , z] = transformPoint(stands, [corner[0]!, 0, corner[1]!])
      return [x, z] as [number, number]
    }),
    bottom: middle - height / 2,
    top: middle + height / 2,
  }
}

/** Whether something else already stands where the node would, on the ground or on a top. */
export function isOccupied(node: AnyNode, nodes: Nodes): boolean {
  const own = takenBy(node, nodes)
  if (!own) return false
  return nearby(node.parentId, own.at, own.reach, nodes).some((other) => {
    const its = other.id !== node.id && takenBy(other, nodes)
    return (
      its &&
      own.bottom < its.top - APART &&
      its.bottom < own.top - APART &&
      polygonsOverlap(own.plan, its.plan)
    )
  })
}
