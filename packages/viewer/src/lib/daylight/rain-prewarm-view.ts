import {
  Box3,
  type BufferGeometry,
  type Camera,
  Frustum,
  type Layers,
  type Material,
  Matrix4,
  type Object3D,
  Sphere,
  Vector3,
} from 'three'
import { daylightRooms } from './rooms'

type Loose = Record<string, any>

/** The view is looked at again once it has moved by so many metres, or turned by such a cosine. */
const VIEW_STEP_M = 3
const VIEW_TURN = 0.94
/** How far a pane shows its drops, in metres. See `applyGlassRain`. */
export const PANE_REACH_M = 40
/** How far the room that a pane belongs to may run past it, in the wall that it stands in. */
const PANE_WALL_M = 0.6

export const isShown = (object: Object3D | null): boolean =>
  !object || (object.visible && isShown(object.parent))

/** Splits what comes first off a list, after so many materials. */
export function splitAfter<T extends { material: Material }>(
  candidates: T[],
  materials: number,
): [T[], T[]] {
  const seen = new Set<Material>()
  const end = candidates.findIndex(({ material }) => seen.add(material).size > materials)
  return end < 0 ? [candidates, []] : [candidates.slice(0, end), candidates.slice(end)]
}

/** Tells of an object whether the camera sees its bounds, and how far they are from the eye. */
export function lookAround(camera: Camera) {
  const eye = new Vector3().setFromMatrixPosition(camera.matrixWorld)
  const toClip = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  const { coordinateSystem, reversedDepth } = camera
  const view = new Frustum().setFromProjectionMatrix(toClip, coordinateSystem, reversedDepth)
  const [bounds, near] = [new Sphere(), new Box3()]
  return (object: Loose, geometry: BufferGeometry) => {
    if (object.frustumCulled === false) return { inView: true, away: 0, radius: 1 }
    // Instances have bounds of their own, which hold all of them.
    const owner = object.boundingSphere !== undefined ? object : geometry
    if (!owner.boundingSphere) owner.computeBoundingSphere()
    bounds.copy(owner.boundingSphere).applyMatrix4(object.matrixWorld)
    const [inView, { radius }] = [view.intersectsSphere(bounds), bounds]
    let away = Math.max(0, bounds.distanceToPoint(eye))
    if (inView && !away) {
      // The sphere of a facade holds most of what is in front of it.
      if (!owner.boundingBox) owner.computeBoundingBox()
      away = near.copy(owner.boundingBox).applyMatrix4(object.matrixWorld).distanceToPoint(eye)
    }
    return { inView, radius, away }
  }
}

/** Whether the camera shows another view than the one it had at `then`. */
export function hasMoved(camera: Camera, { elements: then }: Matrix4): boolean {
  const now = camera.matrixWorld.elements
  const along = (column: number, of: (a: number, b: number) => number) =>
    [0, 1, 2].reduce((sum, i) => sum + of(now[column + i]!, then[column + i]!), 0)
  return (
    along(12, (a, b) => (a - b) ** 2) > VIEW_STEP_M ** 2 || along(8, (a, b) => a * b) < VIEW_TURN
  )
}

const [box, corner, size] = [new Box3(), new Vector3(), new Vector3()]
/**
 * Whether all of an object is in rooms, where no rain falls, and all around it for so many metres:
 * the room map runs past a wall, and past the pane that stands in it.
 */
export function isIndoors(object: Loose, geometry: BufferGeometry, around = 0): boolean {
  const owner = object.boundingBox !== undefined ? object : geometry
  if (!owner.boundingBox) owner.computeBoundingBox()
  const { min } = box
    .copy(owner.boundingBox)
    .applyMatrix4(object.matrixWorld)
    .expandByScalar(around)
  box.getSize(size)
  if (!Number.isFinite(size.x + size.y + size.z + min.x + min.y + min.z)) return false
  for (let i = 0; i < 27; i++) {
    corner.set(i % 3, Math.floor(i / 3) % 3, Math.floor(i / 9)).multiplyScalar(0.5)
    if (!daylightRooms.isEnclosedAt(corner.multiply(size).add(min)).inside) return false
  }
  return true
}

/** Where a draw is that the camera sees and that shows the rain, if there is any, or null. */
export function reachOf(
  { object, geometry, material }: Loose,
  layers: Layers,
  look: ReturnType<typeof lookAround>,
  rainy: boolean,
) {
  if (!object.layers.test(layers)) return null
  const at = look(object, geometry)
  if (!at.inView || (material.transparent && at.away > PANE_REACH_M)) return null
  return rainy && isIndoors(object, geometry, material.transparent ? PANE_WALL_M : 0) ? null : at
}
