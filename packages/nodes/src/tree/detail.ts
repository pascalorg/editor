import type { Camera, Mesh, Object3D, Vector3 } from 'three'
import { Vector3 as Vec3 } from 'three'
import { treeDetailLevels } from './geometry'

export type TreeDetail = 'near' | 'far'

/** A tree draws its far level once it is shorter than this share of the view height, and
 * comes back to near only above `FAR_SHARE * FAR_HYSTERESIS`, so a tree sitting at the
 * threshold does not flicker. */
export const FAR_SHARE = 0.06
export const FAR_HYSTERESIS = 1.25

const eye = new Vec3()

/** The share of the view height a tree of this height takes, at this world point. */
export function treeScreenShare(camera: Camera, heightM: number, at: Vector3): number {
  const view = camera as Camera & {
    isPerspectiveCamera?: boolean
    isOrthographicCamera?: boolean
    fov: number
    zoom: number
    top: number
    bottom: number
  }
  if (view.isOrthographicCamera)
    return (heightM * view.zoom) / Math.max(1e-6, view.top - view.bottom)
  if (!view.isPerspectiveCamera) return 1
  const distance = Math.max(1e-6, at.distanceTo(eye.setFromMatrixPosition(camera.matrixWorld)))
  return (heightM * view.zoom) / (2 * distance * Math.tan((view.fov * Math.PI) / 360))
}

/** The level this tree should draw, keeping the current one inside the hysteresis band. */
export function treeDetailFor(share: number, current: TreeDetail): TreeDetail {
  if (current === 'near') return share < FAR_SHARE ? 'far' : 'near'
  return share > FAR_SHARE * FAR_HYSTERESIS ? 'near' : 'far'
}

/** The live tree mesh under a tree node's root that carries both detail levels. */
export function treeDetailMesh(root: Object3D | undefined): Mesh | undefined {
  let found: Mesh | undefined
  root?.traverse((object) => {
    if (!found && (object as Mesh).isMesh && treeDetailLevels(object as Mesh))
      found = object as Mesh
  })
  return found
}
