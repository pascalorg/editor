import { type Camera, type Vector3, WebGPUCoordinateSystem } from 'three'

/**
 * Whether a point projected with `camera` lies between the near and the far plane, where it is
 * drawn. What stands behind a perspective camera does not, though its x and y may fall on the
 * screen. An orthographic camera whose near plane is behind it draws what stands there.
 */
export function isWithinDrawnDepth({ z }: Vector3, camera: Camera): boolean {
  const lowest = camera.reversedDepth || camera.coordinateSystem === WebGPUCoordinateSystem ? 0 : -1
  // Level with a perspective camera the depth is no number, and so in no range.
  return z >= lowest && z <= 1
}
