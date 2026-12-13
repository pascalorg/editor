import {
  type AnyNode,
  FLAT_GROUND_Y,
  type GridEvent,
  groundHeightAt,
  type NodeEvent,
  raycastTerrain,
  relativeSurfaceFrame,
  terrainFieldOf,
  worldPoses,
} from '@pascal-app/core'
import { frame, transformPoint } from '@pascal-app/core/procedural-items'
import { useViewer } from '@pascal-app/viewer'
import { authoredPlacementPoint, presentedPlacementPoint } from './placement-presentation'

/** Ground samples and authored drawing points use the parent's local frame. */
export function familyGroundPoint(
  parent: AnyNode | undefined,
  point: readonly number[],
): [number, number, number] {
  return [point[0]!, groundHeightAt(parent, point[0]!, point[2]!), point[2]!]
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
  const localRay = 'localRay' in event ? event.localRay : undefined
  const nativeRay = event.nativeEvent?.ray
  let origin = nativeRay?.origin.toArray()
  let direction = nativeRay?.direction.toArray()
  if (localRay) {
    const frameId = 'localFrameId' in event ? event.localFrameId : undefined
    const rayFrame = frameId ? poses.pose(frameId) : null
    origin = rayFrame
      ? presentedPlacementPoint(transformPoint(rayFrame, localRay.origin), frameId, nodes)
      : localRay.origin
    direction = rayFrame
      ? ([0, 1, 2].map((i) =>
          rayFrame.axes.reduce((sum, axis, j) => sum + axis[i]! * localRay.direction[j]!, 0),
        ) as [number, number, number])
      : localRay.direction
  }
  if (origin && direction) {
    origin = localPoint(origin)
    direction = parentFrame.axes.map((axis) =>
      axis.reduce((sum, value, i) => sum + value * direction![i]!, 0),
    ) as [number, number, number]
    const field = terrainFieldOf(parent)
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
  return transformPoint(parentFrame, familyGroundPoint(parent, localPoint(event.position)))
}
