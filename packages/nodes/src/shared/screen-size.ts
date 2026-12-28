import { useFrame } from '@react-three/fiber'
import type { RefObject } from 'react'
import {
  type Camera,
  type Group,
  MathUtils,
  type OrthographicCamera,
  type PerspectiveCamera,
  Vector3,
} from 'three'

const scratch = new Vector3()

/** World metres one screen pixel covers at a world point; 0 for a camera that is neither kind. */
export function worldUnitsPerPixel(camera: Camera, worldPoint: Vector3, viewportHeight: number) {
  if ((camera as PerspectiveCamera).isPerspectiveCamera) {
    const perspective = camera as PerspectiveCamera
    const depth = Math.abs(scratch.copy(worldPoint).applyMatrix4(perspective.matrixWorldInverse).z)
    return (
      (2 * depth * Math.tan(MathUtils.degToRad(perspective.getEffectiveFOV() * 0.5))) /
      Math.max(viewportHeight, 1)
    )
  }
  if ((camera as OrthographicCamera).isOrthographicCamera) {
    const orthographic = camera as OrthographicCamera
    return (
      (orthographic.top - orthographic.bottom) / Math.max(orthographic.zoom * viewportHeight, 1)
    )
  }
  return 0
}

const worldPosition = new Vector3()

/** Keeps a group the same size on screen, within a smallest and a largest scale. */
export function useScreenSizedGroup(
  ref: RefObject<Group | null>,
  radiusPx: number,
  minScale: number,
  maxScale: number,
) {
  useFrame(({ camera, size }) => {
    const group = ref.current
    if (!group) return
    group.getWorldPosition(worldPosition)
    const scale = worldUnitsPerPixel(camera, worldPosition, size.height) * radiusPx
    if (Number.isFinite(scale)) group.scale.setScalar(MathUtils.clamp(scale, minScale, maxScale))
  })
}
