import type { Camera, Mesh, Object3D } from 'three'
import { StandardDrawingPipeline } from 'three/webgpu'

/** Actual draw-list submissions of opaque indexed batches for this camera. */
export function projectedBatchDraws(objects: Object3D[], camera: Camera): Mesh[] {
  const pipeline = new StandardDrawingPipeline()
  pipeline.renderer = { sortObjects: true } as NonNullable<typeof pipeline.renderer>
  camera.updateMatrixWorld()
  pipeline.begin(camera, {})
  const draws: Mesh[] = []
  const list = { push: (mesh: Mesh) => draws.push(mesh) }
  for (const object of objects) {
    if (!object.userData.nodeBatch) continue
    object.updateWorldMatrix(true, true)
    pipeline.project(object, camera, 0, list, null!)
  }
  return draws
}
