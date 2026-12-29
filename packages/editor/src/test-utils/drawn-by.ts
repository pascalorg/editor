import { type OrthographicCamera, type PerspectiveCamera, WebGPUCoordinateSystem } from 'three'

/** Leaves `camera` as the renderer does once it has drawn with it, with its depth reversed or not. */
export function drawnBy<T extends PerspectiveCamera | OrthographicCamera>(
  camera: T,
  reversed = true,
  coordinateSystem: T['coordinateSystem'] = WebGPUCoordinateSystem,
): T {
  Object.assign(camera, { coordinateSystem, _reversedDepth: reversed })
  camera.updateProjectionMatrix()
  camera.updateMatrixWorld(true)
  return camera
}
