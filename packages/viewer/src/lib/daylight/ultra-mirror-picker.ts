import { Box3, type Camera, Frustum, Matrix4, type Mesh, type Object3D, Vector3 } from 'three'
import { refreshCompiledSource } from '../../engine/compiler/stand-in'

export type MirrorSite = {
  mesh: Mesh
  /** Outward normal of the glass, in the mesh's own space. */
  normal: Vector3
}

/** A challenger must be this much closer, so two mirrors at a similar distance never take turns. */
const SWAP_RATIO = 0.8

const frustum = new Frustum()
const viewProjection = new Matrix4()
const box = new Box3()
const eye = new Vector3()
const centre = new Vector3()
const facing = new Vector3()

const shown = (object: Object3D | null): boolean =>
  !object || (object.visible && shown(object.parent))

/**
 * The `limit` mirrors worth a reflection pass: the nearest in view, then those already active.
 * Slots left over go to the nearest others, so their shaders exist before the eye turns to them.
 */
export function pickMirrors<T extends MirrorSite>(
  sites: readonly T[],
  active: { has(site: T): boolean },
  camera: Camera,
  limit: number,
): T[] {
  camera.updateWorldMatrix(true, false)
  eye.setFromMatrixPosition(camera.matrixWorld)
  viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  frustum.setFromProjectionMatrix(viewProjection, camera.coordinateSystem, camera.reversedDepth)
  return sites
    .map((site) => {
      const { mesh, normal } = site
      refreshCompiledSource(mesh)
      mesh.updateWorldMatrix(true, false)
      box.setFromObject(mesh)
      box.getCenter(centre)
      facing.copy(normal).transformDirection(mesh.matrixWorld)
      const kept = active.has(site)
      const inView =
        shown(mesh) && frustum.intersectsBox(box) && eye.clone().sub(centre).dot(facing) > 0.01
      const distance = box.distanceToPoint(eye) * (kept ? SWAP_RATIO : 1)
      return { site, distance, rank: inView ? 0 : kept ? 1 : 2 }
    })
    .sort((a, b) => a.rank - b.rank || a.distance - b.distance)
    .slice(0, limit)
    .map(({ site }) => site)
}
