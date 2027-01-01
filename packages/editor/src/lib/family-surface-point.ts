import {
  type AnyNode,
  FLAT_GROUND_Y,
  findLevelAncestorId,
  type GridEvent,
  groundHeightAt,
  levelBaseElevationAt,
  type NodeEvent,
  nodeAt,
  raycastTerrain,
  relativeSurfaceFrame,
  terrainFieldOf,
  worldPoses,
} from '@pascal-app/core'
import { frame, transformPoint } from '@pascal-app/core/procedural-items'
import { useViewer } from '@pascal-app/viewer'
import { getGridEventScreenProjection } from './grid-event-presentation'
import { authoredPlacementPoint, presentedPlacementPoint } from './placement-presentation'
import { type PlacePointer, pointerIn } from './placement-scene'

/** Ground samples and authored drawing points use the parent's local frame. */
export function familyGroundPoint(
  parent: AnyNode | undefined,
  point: readonly number[],
  nodes: Readonly<Record<string, AnyNode>>,
): [number, number, number] {
  return [point[0]!, groundHeightAt(parent, nodes, point[0]!, point[2]!), point[2]!]
}

/** The pointer's ray in the presented world; null for an event that carries none (the plan view). */
export function worldRayOf(event: GridEvent | NodeEvent, nodes: Readonly<Record<string, AnyNode>>) {
  const localRay = 'localRay' in event ? event.localRay : undefined
  if (!localRay) {
    const ray = event.nativeEvent?.ray
    return ray ? { origin: ray.origin.toArray(), direction: ray.direction.toArray() } : null
  }
  const frameId = 'localFrameId' in event ? event.localFrameId : undefined
  const pose = frameId ? worldPoses(nodes, { explicitParents: true }).pose(frameId) : null
  if (!pose) return localRay
  return {
    origin: presentedPlacementPoint(transformPoint(pose, localRay.origin), frameId, nodes),
    direction: [0, 1, 2].map((i) =>
      pose.axes.reduce((sum, axis, j) => sum + axis[i]! * localRay.direction[j]!, 0),
    ) as [number, number, number],
  }
}

/** The pointer in a storey's own frame: along its ray in 3D, at its point in plan. */
export function storeyPointer(
  event: GridEvent | NodeEvent,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  plan = false,
): PlacePointer {
  const ray = plan ? null : worldRayOf(event, nodes)
  const pose = worldPoses(nodes, { explicitParents: true }).pose(levelId) ?? frame([0, 0, 0])
  return pointerIn(
    ray
      ? {
          origin: authoredPlacementPoint([...ray.origin], levelId, nodes),
          direction: [...ray.direction],
        }
      : { at: familySurfacePoint(event, undefined, nodes) },
    pose,
  )
}

/** Where the pointer meets a height of a storey, in the world; null for one that carries no ray. */
export function pointerAtHeight(
  event: GridEvent | NodeEvent,
  levelId: string,
  height: number,
  nodes: Readonly<Record<string, AnyNode>>,
): [number, number, number] | null {
  const ray = worldRayOf(event, nodes)
  if (!ray || Math.abs(ray.direction[1]) <= 1e-8) return null
  const pose = worldPoses(nodes, { explicitParents: true }).pose(levelId) ?? frame([0, 0, 0])
  const plane = presentedPlacementPoint(transformPoint(pose, [0, height, 0]), levelId, nodes)
  const distance = (plane[1] - ray.origin[1]) / ray.direction[1]
  if (distance < 0) return null
  const at = ray.origin.map((value, i) => value + distance * ray.direction[i]!)
  return authoredPlacementPoint(at as [number, number, number], levelId, nodes)
}

/**
 * Where a pointer draws on a storey, in the storey's own frame. On a surface of that storey it is
 * the point it hit. Anywhere else the height it reports is not the storey's (the plane it was read on
 * can lie at another storey, and so can what it hit), so the point is where the pointer meets the
 * storey's own base: its plane, or the sculpted ground it stands on.
 */
export function storeySurfacePoint(
  event: GridEvent | NodeEvent,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): { point: [number, number, number]; onSurface: boolean } {
  const pose = worldPoses(nodes, { explicitParents: true }).pose(levelId) ?? frame([0, 0, 0])
  const local = (point: [number, number, number]) =>
    relativeSurfaceFrame(frame(point), pose).position
  const point = local(familySurfacePoint(event, undefined, nodes))
  const hostId = 'node' in event ? event.node.id : event.surfaceHit?.hostId
  if (hostId && findLevelAncestorId(hostId, nodes) === levelId) return { point, onSurface: true }
  const base = levelBaseElevationAt(nodes, levelId, point[0], point[2])
  if (Math.abs(point[1] - base) > 1e-3) {
    const met = pointerAtHeight(event, levelId, base, nodes)
    if (met) {
      const at = local(met)
      return {
        point: [at[0], levelBaseElevationAt(nodes, levelId, at[0], at[2]), at[2]],
        onSurface: false,
      }
    }
  }
  return { point: [point[0], base, point[2]], onSurface: false }
}

/** Resolve empty-canvas ground from this event's ray, never the previous grid plane. */
export function familySurfacePoint(
  event: GridEvent | NodeEvent,
  parent: AnyNode | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
): [number, number, number] {
  if (!parent)
    return authoredPlacementPoint(
      event.position,
      'node' in event
        ? event.node.id
        : (event.surfaceHit?.hostId ?? useViewer.getState().selection.levelId),
      nodes,
    )
  const poses = worldPoses(nodes, { explicitParents: true })
  const parentFrame = poses.pose(parent.id) ?? frame([0, 0, 0])
  const localPoint = (point: [number, number, number]) =>
    relativeSurfaceFrame(frame(point), parentFrame).position
  const ray = worldRayOf(event, nodes)
  if (ray) {
    const origin = localPoint(ray.origin)
    const direction = parentFrame.axes.map((axis) =>
      axis.reduce((sum, value, i) => sum + value * ray.direction[i]!, 0),
    ) as [number, number, number]
    const field = terrainFieldOf(nodeAt(nodes, parent.id, 'site'), nodes)
    const hit = field ? raycastTerrain(field, origin, direction) : null
    if (hit) return transformPoint(parentFrame, [hit.x, hit.y, hit.z])
    if (!field && Math.abs(direction[1]) > 1e-8) {
      const distance = (FLAT_GROUND_Y - origin[1]) / direction[1]
      if (distance >= 0)
        return transformPoint(
          parentFrame,
          origin.map((value, i) => value + distance * direction![i]!) as [number, number, number],
        )
    }
  }
  const onSitePlan = 'localPosition' in event && getGridEventScreenProjection(event)?.sitePlan
  const drawn = onSitePlan ? event.localPosition : localPoint(event.position)
  return transformPoint(parentFrame, familyGroundPoint(parent, drawn, nodes))
}
