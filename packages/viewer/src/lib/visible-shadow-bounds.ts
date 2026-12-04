import { Box3, type Camera, type DirectionalLight, Frustum, Matrix4, Plane, Vector3 } from 'three'

function boxPlanes(bounds: Box3): Plane[] {
  return [
    new Plane(new Vector3(1, 0, 0), -bounds.min.x),
    new Plane(new Vector3(-1, 0, 0), bounds.max.x),
    new Plane(new Vector3(0, 1, 0), -bounds.min.y),
    new Plane(new Vector3(0, -1, 0), bounds.max.y),
    new Plane(new Vector3(0, 0, 1), -bounds.min.z),
    new Plane(new Vector3(0, 0, -1), bounds.max.z),
  ]
}

/** Vertices of a convex intersection, including crossings of its edges. */
function intersectionPoints(planes: Plane[]): Vector3[] {
  const points: Vector3[] = []
  for (let i = 0; i < planes.length; i++)
    for (let j = i + 1; j < planes.length; j++)
      for (let k = j + 1; k < planes.length; k++) {
        const a = planes[i]!,
          b = planes[j]!,
          c = planes[k]!
        const bc = new Vector3().crossVectors(b.normal, c.normal)
        const denominator = a.normal.dot(bc)
        if (Math.abs(denominator) < 1e-10) continue
        const point = bc
          .multiplyScalar(-a.constant)
          .addScaledVector(new Vector3().crossVectors(c.normal, a.normal), -b.constant)
          .addScaledVector(new Vector3().crossVectors(a.normal, b.normal), -c.constant)
          .divideScalar(denominator)
        if (planes.every((plane) => plane.distanceToPoint(point) >= -1e-6)) points.push(point)
      }
  return points
}

export function visibleShadowPoints(camera: Camera, bounds: Box3): Vector3[] {
  const frustum = new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    camera.coordinateSystem,
    camera.reversedDepth,
  )
  return intersectionPoints([...frustum.planes, ...boxPlanes(bounds)])
}

/**
 * Clamp only partial views; a full building view retains its calibrated fit. XY covers visible
 * receivers; depth includes their upstream casters, even behind the eye or on upper floors.
 */
export function clampShadowToView(
  light: DirectionalLight,
  camera: Camera,
  sceneBounds: Box3,
  direction: Vector3,
): boolean {
  if (sceneBounds.isEmpty()) return false
  const receivers = sceneBounds.clone().expandByScalar(2)
  receivers.min.y = Math.min(receivers.min.y, -0.07)
  const frustum = new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    camera.coordinateSystem,
    camera.reversedDepth,
  )
  const corners = Array.from(
    { length: 8 },
    (_, i) =>
      new Vector3(
        i & 1 ? receivers.max.x : receivers.min.x,
        i & 2 ? receivers.max.y : receivers.min.y,
        i & 4 ? receivers.max.z : receivers.min.z,
      ),
  )
  if (corners.every((point) => frustum.containsPoint(point))) return false
  // Include the ground reached by the building's shadows: a receiver can be outside the
  // building AABB while an off-camera roof still shadows it.
  const ground = receivers.min.y
  if (direction.y > 1e-6) {
    for (const corner of corners) {
      receivers.expandByPoint(
        corner.clone().addScaledVector(direction, -(corner.y - ground) / direction.y),
      )
    }
  }
  const points = visibleShadowPoints(camera, receivers)
  if (!points.length) return false
  const rotation = new Matrix4().lookAt(direction, new Vector3(), new Vector3(0, 1, 0))
  const view = rotation.clone().transpose()
  const visible = new Box3().setFromPoints(points.map((point) => point.applyMatrix4(view)))
  const cam = light.shadow.camera
  // Quantized extents and an absolute light-space texel grid keep sub-texel camera motion stable.
  const width = Math.ceil((visible.max.x - visible.min.x + 2) * 16) / 16
  const height = Math.ceil((visible.max.y - visible.min.y + 2) * 16) / 16
  const texelX = width / light.shadow.mapSize.x
  const texelY = height / light.shadow.mapSize.y
  const center = visible.getCenter(new Vector3())
  center.x = Math.round(center.x / texelX) * texelX
  center.y = Math.round(center.y / texelY) * texelY
  // Clip the caster box to the receiver column in light space. A distant wing cannot cast
  // into this column and must not dilute depth precision (or magnify the shadow depth bias).
  const xAxis = new Vector3(1, 0, 0).transformDirection(rotation)
  const yAxis = new Vector3(0, 1, 0).transformDirection(rotation)
  const casterPoints = intersectionPoints([
    ...boxPlanes(sceneBounds.clone().expandByScalar(2)),
    new Plane(xAxis, width / 2 - center.x),
    new Plane(xAxis.clone().negate(), width / 2 + center.x),
    new Plane(yAxis, height / 2 - center.y),
    new Plane(yAxis.clone().negate(), height / 2 + center.y),
  ])
  const depth = new Box3().setFromPoints(casterPoints.map((point) => point.applyMatrix4(view)))
  depth.union(visible)
  center.z = depth.max.z + 10
  light.position.copy(center).applyMatrix4(rotation)
  light.target.position.copy(light.position).sub(direction.clone().normalize())
  light.target.updateMatrixWorld()
  light.updateMatrixWorld()
  cam.left = -width / 2
  cam.right = width / 2
  cam.bottom = -height / 2
  cam.top = height / 2
  cam.near = 0.1
  cam.far = depth.max.z - depth.min.z + 20
  cam.updateProjectionMatrix()
  return true
}
