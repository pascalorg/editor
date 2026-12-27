import type { AngleHandle, AnyNode, ExtentHandle, PointHandle, SceneApi } from '@pascal-app/core'
import { Matrix3, type Matrix4, Plane, Quaternion, type Ray, Vector3 } from 'three'
import { createAngleSweep } from './descriptor-drag'

/**
 * The 3D rig's pointer inputs: a world ray becomes the same scalar or vector
 * the floor plan derives from a plan point (`plan-handle-drag.ts`), so a drag
 * on one descriptor commits the same edit from either view.
 */

const _toOrigin = new Vector3()

/** Parameter along an axis line of the point closest to a ray. */
export function closestAxisParameterToRay(
  axisOrigin: Vector3,
  axisDirection: Vector3,
  ray: Ray,
): number {
  _toOrigin.subVectors(axisOrigin, ray.origin)
  const b = axisDirection.dot(ray.direction)
  const d = axisDirection.dot(_toOrigin)
  const e = ray.direction.dot(_toOrigin)
  const denominator = 1 - b * b
  if (Math.abs(denominator) < 1e-6) return -d
  const axisParameter = (b * e - d) / denominator
  const rayParameter = e + b * axisParameter
  if (rayParameter < 0) return -d
  return axisParameter
}

/**
 * Extent: the pointer's travel along the handle's axis since grab, in the
 * node's local units. Null when the axis degenerates.
 */
export function createExtentRayInput({
  descriptor,
  initialNode,
  sceneApi,
  handlePosition,
  frame,
  grabRay,
}: {
  descriptor: ExtentHandle<AnyNode>
  initialNode: AnyNode
  sceneApi: SceneApi
  handlePosition: readonly [number, number, number]
  /** Node-local to world. */
  frame: Matrix4
  grabRay: Ray
}): ((ray: Ray) => number) | null {
  const position = new Vector3()
  const quaternion = new Quaternion()
  const scale = new Vector3()
  frame.decompose(position, quaternion, scale)
  const origin = new Vector3(...handlePosition).applyMatrix4(frame)
  const dragAxis = descriptor.dragAxis?.(initialNode, sceneApi)
  const axis = dragAxis
    ? new Vector3(...dragAxis).normalize()
    : new Vector3(
        descriptor.axis === 'x' ? 1 : 0,
        descriptor.axis === 'y' ? 1 : 0,
        descriptor.axis === 'z' ? 1 : 0,
      )
  const localToWorld = axis.clone().multiply(scale).length()
  axis.applyQuaternion(quaternion).normalize()
  if (Math.abs(localToWorld) < 1e-6 || axis.lengthSq() === 0) return null
  const grab = closestAxisParameterToRay(origin, axis, grabRay) / localToWorld
  return (ray) => closestAxisParameterToRay(origin, axis, ray) / localToWorld - grab
}

/**
 * Angle: the drag plane (horizontal through the handle, or the node's facing
 * plane for a wall-face spin) and the sweep about the pivot since grab.
 */
export function createAngleRayInput({
  descriptor,
  node,
  sceneApi,
  handlePosition,
  frame,
}: {
  descriptor: AngleHandle<AnyNode>
  node: AnyNode
  sceneApi: SceneApi
  handlePosition: readonly [number, number, number]
  frame: Matrix4
}): { plane: Plane; begin(hit: Vector3): (hit: Vector3) => number } {
  const customAxis = descriptor.rotationAxis?.(node, sceneApi)
  const nodeNormal = !customAxis && descriptor.rotationPlane === 'node-normal'
  const center = descriptor.rotationCenter
    ? new Vector3(...descriptor.rotationCenter(node, sceneApi)).applyMatrix4(frame)
    : new Vector3().setFromMatrixPosition(frame)
  const handleY = new Vector3(...handlePosition).applyMatrix4(frame).y
  const axis = customAxis
    ? new Vector3(...customAxis).transformDirection(frame).normalize()
    : nodeNormal
      ? new Vector3().setFromMatrixColumn(frame, 2).normalize()
      : new Vector3(0, 1, 0)
  const plane =
    customAxis || nodeNormal
      ? new Plane().setFromNormalAndCoplanarPoint(axis, center)
      : new Plane(new Vector3(0, 1, 0), -handleY)
  let u = new Vector3(1, 0, 0)
  if (customAxis || nodeNormal) {
    const up = new Vector3(0, 1, 0)
    u = up.clone().addScaledVector(axis, -up.dot(axis))
    if (u.lengthSq() < 1e-6) u = new Vector3(1, 0, 0).addScaledVector(axis, -axis.x)
    u.normalize()
  }
  const v =
    customAxis || nodeNormal
      ? new Vector3().crossVectors(axis, u).normalize()
      : new Vector3(0, 0, 1)
  const bearing = (hit: Vector3) => {
    const d = hit.clone().sub(center)
    return Math.atan2(d.dot(v), d.dot(u))
  }
  return {
    plane,
    begin(hit) {
      const sweep = createAngleSweep(descriptor, bearing(hit))
      return (next) => sweep(bearing(next))
    },
  }
}

/**
 * Point: the drag plane through the handle (the floor plane, or the node's
 * facing plane) and the pointer's travel since grab in the parent frame.
 */
export function createPointRayInput({
  descriptor,
  handlePosition,
  frame,
  parentFrame,
}: {
  descriptor: PointHandle<AnyNode>
  handlePosition: readonly [number, number, number]
  frame: Matrix4
  parentFrame: Matrix4
}): { plane: Plane; begin(hit: Vector3): (hit: Vector3) => [number, number, number] } {
  const grabPoint = new Vector3(...handlePosition).applyMatrix4(frame)
  const normal =
    descriptor.plane === 'node-normal'
      ? new Vector3().setFromMatrixColumn(frame, 2).normalize()
      : new Vector3(0, 1, 0)
  const toParent = new Matrix3().setFromMatrix4(parentFrame.clone().invert())
  return {
    plane: new Plane().setFromNormalAndCoplanarPoint(normal, grabPoint),
    begin(grab) {
      const start = grab.clone()
      return (hit) => {
        const delta = hit.clone().sub(start).applyMatrix3(toParent)
        return [delta.x, delta.y, delta.z]
      }
    },
  }
}

/** The point a point drag moves, in the parent frame: the node's position, else the handle's. */
export function pointDragStart(
  node: AnyNode,
  handlePosition: readonly [number, number, number],
  frame: Matrix4,
  parentFrame: Matrix4,
): [number, number, number] {
  const position = (node as { position?: unknown }).position
  if (Array.isArray(position)) return [position[0], position[1], position[2]]
  const p = new Vector3(...handlePosition)
    .applyMatrix4(frame)
    .applyMatrix4(parentFrame.clone().invert())
  return [p.x, p.y, p.z]
}
