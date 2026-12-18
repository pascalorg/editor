import { type Box3, type Camera, type DirectionalLight, Frustum, Matrix4, Vector3 } from 'three'

// The viewer's single shadow-casting key and its target are both posed in world space.
// Keep each canvas independent and read the live light, even when the eye hasn't moved.
const keys = new WeakMap<Camera, DirectionalLight>()
export function setLodShadowLight(camera: Camera, light: DirectionalLight | null) {
  if (light) keys.set(camera, light)
  else keys.delete(camera)
}

const shadowView = new Frustum()
const pose = new Matrix4()
const position = new Vector3()
const target = new Vector3()
const up = new Vector3()
const projection = new Matrix4()
const ray = new Vector3()
const corner = new Vector3()
let lastSystem: number | undefined, lastReversed: boolean | undefined

export function shadowReachesView(camera: Camera, view: Frustum, box: Box3): boolean {
  const light = keys.get(camera)
  if (!light?.castShadow || !light.visible || light.intensity <= 0 || light.shadow.intensity <= 0)
    return false

  // Selection precedes the shadow pass, so its camera can still have the previous pose.
  const map = light.shadow.camera
  if (
    lastSystem !== map.coordinateSystem ||
    lastReversed !== map.reversedDepth ||
    !up.equals(map.up) ||
    !position.equals(light.position) ||
    !target.equals(light.target.position) ||
    !projection.equals(map.projectionMatrix)
  ) {
    lastSystem = map.coordinateSystem
    lastReversed = map.reversedDepth
    up.copy(map.up)
    position.copy(light.position)
    target.copy(light.target.position)
    projection.copy(map.projectionMatrix)
    pose.identity().lookAt(position, target, map.up).setPosition(position)
    ray.setFromMatrixColumn(pose, 2).negate()
    pose.invert().premultiply(projection)
    shadowView.setFromProjectionMatrix(pose, map.coordinateSystem, map.reversedDepth)
  }
  if (!shadowView.intersectsBox(box)) return false

  // Sweep the box along the light rays. Each plane clips the interval of travel
  // for which any corner can still be inside. No receiver can lie beyond the map.
  let enter = 0
  let exit = map.far - map.near
  for (const plane of view.planes) {
    const n = plane.normal
    corner.set(
      n.x > 0 ? box.max.x : box.min.x,
      n.y > 0 ? box.max.y : box.min.y,
      n.z > 0 ? box.max.z : box.min.z,
    )
    const distance = plane.distanceToPoint(corner)
    const speed = n.dot(ray)
    if (speed > 0) enter = Math.max(enter, -distance / speed)
    else if (speed < 0) exit = Math.min(exit, -distance / speed)
    else if (distance < 0) return false
    if (enter > exit) return false
  }
  return true
}
