import { type Box3, type Camera, type DirectionalLight, Frustum, Matrix4, Vector3 } from 'three'

// S6 selects tiers before fitting the sun. Publish its final pose once per
// change, then wake the next scan even when the eye is stationary.
type Shadow = {
  system: number
  reversed: boolean
  up: Vector3
  position: Vector3
  target: Vector3
  projection: Matrix4
  view: Frustum
  ray: Vector3
  depth: number
}
const keys = new WeakMap<Camera, Shadow>()
const pose = new Matrix4()
const corner = new Vector3()

export const lodShadow = (camera: Camera) => keys.get(camera)

export function syncLodShadow(camera: Camera, light?: DirectionalLight | null): boolean {
  if (!light?.castShadow || !light.visible || light.intensity <= 0 || light.shadow.intensity <= 0)
    return keys.delete(camera)

  const last = keys.get(camera)
  const map = light.shadow.camera
  if (
    last?.system === map.coordinateSystem &&
    last.reversed === map.reversedDepth &&
    last.up.equals(map.up) &&
    last.position.equals(light.position) &&
    last.target.equals(light.target.position) &&
    last.projection.equals(map.projectionMatrix)
  )
    return false

  // The key and its target are in world space. The shadow camera itself
  // may still hold the previous pass's view matrix.
  pose.identity().lookAt(light.position, light.target.position, map.up).setPosition(light.position)
  const ray = new Vector3().setFromMatrixColumn(pose, 2).negate()
  pose.invert().premultiply(map.projectionMatrix)
  keys.set(camera, {
    system: map.coordinateSystem,
    reversed: map.reversedDepth,
    up: map.up.clone(),
    position: light.position.clone(),
    target: light.target.position.clone(),
    projection: map.projectionMatrix.clone(),
    view: new Frustum().setFromProjectionMatrix(pose, map.coordinateSystem, map.reversedDepth),
    ray,
    depth: map.far - map.near,
  })
  return true
}

export function shadowReachesView(camera: Camera, view: Frustum, box: Box3): boolean {
  const shadow = keys.get(camera)
  if (!shadow?.view.intersectsBox(box)) return false

  // Sweep the box along the light rays. Each plane clips the interval of travel
  // for which any corner can still be inside. No receiver can lie beyond the map.
  let enter = 0
  let exit = shadow.depth
  for (const plane of view.planes) {
    const n = plane.normal
    corner.set(
      n.x > 0 ? box.max.x : box.min.x,
      n.y > 0 ? box.max.y : box.min.y,
      n.z > 0 ? box.max.z : box.min.z,
    )
    const distance = plane.distanceToPoint(corner)
    const speed = n.dot(shadow.ray)
    if (speed > 0) enter = Math.max(enter, -distance / speed)
    else if (speed < 0) exit = Math.min(exit, -distance / speed)
    else if (distance < 0) return false
    if (enter > exit) return false
  }
  return true
}
