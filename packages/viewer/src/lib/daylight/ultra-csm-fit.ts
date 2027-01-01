import {
  type Box3,
  type Camera,
  type DirectionalLight,
  type LightShadow,
  type Object3D,
  type OrthographicCamera,
  Vector3,
} from 'three'

/** The geometry of the Ultra cascades: how deep each one goes, and what its map covers. */

export const ULTRA_CSM_CASCADES = 3
/** The last cascade is the building's own fitted map. The others follow the eye. */
export const ULTRA_CSM_WORLD_CASCADE = ULTRA_CSM_CASCADES - 1
export const ULTRA_CSM_MAP_SIZE = 2048
/** Depth that normalizes the split fades. The world cascade has no far limit. */
export const ULTRA_CSM_MAX_FAR = 340
/** Least reach towards the sun: a 321 m tower behind the eye still shades the first cascade. */
export const ULTRA_CSM_LIGHT_MARGIN = 380
export const ULTRA_CSM_SPLITS_M = [42, 130, ULTRA_CSM_MAX_FAR] as const

// Depth bias in metres. The depth range follows the scene, so a bias fixed in depth units would
// detach contact shadows as the range grows.
const CASCADE_DEPTH_BIAS_M = [0.1, 0.26] as const
const CASCADE_NORMAL_BIAS = [0.065, 0.12] as const
const MARGIN_STEP_M = 40
/** Kept clear at the edge of a held map, for the reach of the shadow filter. */
const COVER_INSET = 8 / ULTRA_CSM_MAP_SIZE

type CascadeLight = Object3D & { target: Object3D; shadow: LightShadow }
type Slice = { vertices: { near: Vector3[]; far: Vector3[] } }

const _corner = new Vector3()

/** Where the cascades end, as fractions of `far`. */
export function splitUltraCascades(_count: number, near: number, far: number, target: number[]) {
  // CSMFrustum.split uses distance / far. Keep three nonempty intervals on short lenses.
  const [first, second] = ULTRA_CSM_SPLITS_M
  if (near < first && far > second) {
    target.push(first / far, second / far, 1)
  } else {
    const step = (far - near) / 3
    target.push((near + step) / far, (near + 2 * step) / far, 1)
  }
}

/**
 * Sizes the map of an eye-following cascade, `slack` wider than its slice.
 * The shader reads these live, so they may only change along with the map.
 */
export function fitFollower(
  { shadow }: CascadeLight,
  i: number,
  halfWidth: number,
  slack: number,
  lightMargin: number,
) {
  const cam = shadow.camera as OrthographicCamera
  const scale = 1 + slack
  const half = halfWidth * scale
  cam.left = cam.bottom = -half
  cam.right = cam.top = half
  // CSMShadowNode puts the light at bbox.max.z + lightMargin.
  cam.near = 0.5
  cam.far = lightMargin + 2 * half
  // Wider texels need as much more bias.
  shadow.bias = (-CASCADE_DEPTH_BIAS_M[i]! * scale) / (cam.far - cam.near)
  shadow.normalBias = CASCADE_NORMAL_BIAS[i]! * scale
  cam.updateProjectionMatrix()
}

/**
 * Whether a map, as drawn, still holds every point its cascade can shade, and what shades it.
 * `top` is how far the building reaches towards the sun.
 */
export function mapCovers(
  { shadow }: CascadeLight,
  { vertices: { near, far } }: Slice,
  view: Camera,
  sun: Vector3,
  top: number,
) {
  const { matrix, camera: from } = shadow
  if (top > -from.position.dot(sun)) return false
  return [...near, ...far].every((v) => {
    const { x, y, z } = _corner.copy(v).applyMatrix4(view.matrixWorld).applyMatrix4(matrix)
    return Math.min(x, y, 1 - x, 1 - y) >= COVER_INSET && z >= 0 && z <= 1
  })
}

/** How far `bounds` reaches towards the sun. */
export function reachTowardsSun({ min, max }: Box3, sun: Vector3) {
  let top = -Infinity
  for (let i = 0; i < 8; i++) {
    _corner.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z)
    top = Math.max(top, -_corner.dot(sun))
  }
  return top
}

/** The margin that lifts the lights over a building that rises to `top`, in stable steps. */
export function lightMarginFor(
  current: number,
  slices: readonly Slice[],
  view: Camera,
  sun: Vector3,
  top: number,
) {
  let margin = ULTRA_CSM_LIGHT_MARGIN
  if (top > -Infinity) {
    for (const { vertices } of slices) {
      let slice = -Infinity
      for (const v of [...vertices.near, ...vertices.far]) {
        slice = Math.max(slice, -_corner.copy(v).applyMatrix4(view.matrixWorld).dot(sun))
      }
      margin = Math.max(margin, top - slice + 10)
    }
  }
  if (margin <= current && margin >= current - 3 * MARGIN_STEP_M) return current
  return Math.max(ULTRA_CSM_LIGHT_MARGIN, Math.ceil(margin / MARGIN_STEP_M) * MARGIN_STEP_M)
}

/** The numbers that define the sun's own fitted map. */
export function readSunFit(sun: DirectionalLight) {
  const cam = sun.shadow.camera
  return [
    ...sun.position.toArray(),
    ...sun.target.position.toArray(),
    cam.left,
    cam.right,
    cam.top,
    cam.bottom,
    cam.near,
    cam.far,
    sun.shadow.mapSize.x,
    sun.shadow.mapSize.y,
    sun.shadow.bias,
    sun.shadow.normalBias,
  ]
}

/** A fitted sun hundreds of metres away wobbles by a few ulps. */
export function sameSunFit(a: readonly number[], b: readonly number[]) {
  return a.every((v, k) => Math.abs(v - b[k]!) <= 1e-6)
}

/** Gives the world cascade the sun's own fitted map. */
export function placeOnSunFit(sun: DirectionalLight, light: CascadeLight) {
  const from = sun.shadow.camera
  const to = light.shadow.camera as OrthographicCamera
  light.position.copy(sun.position)
  light.target.position.copy(sun.target.position)
  light.updateMatrixWorld()
  light.target.updateMatrixWorld()
  to.left = from.left
  to.right = from.right
  to.top = from.top
  to.bottom = from.bottom
  to.near = from.near
  to.far = from.far
  to.updateProjectionMatrix()
  light.shadow.mapSize.copy(sun.shadow.mapSize)
  light.shadow.bias = sun.shadow.bias
  light.shadow.normalBias = sun.shadow.normalBias
}
