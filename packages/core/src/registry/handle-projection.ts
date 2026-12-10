import {
  direction,
  type Frame,
  frame,
  IDENTITY_FRAME,
  transformPoint,
} from '../procedural-items/spatial'
import type { HandleDescriptor } from './handles'
import type { SceneApi } from './types'

export type PlanHandleProjection = {
  position: readonly [number, number]
  /** A scalar's direction in plan. Point/action/angle handles have no linear axis. */
  axis: readonly [number, number] | null
  enabled: boolean
}

/** Project a descriptor's local placement through its resolved document frame. No viewer needed. */
export function projectHandleToPlan<N>(
  descriptor: HandleDescriptor<N>,
  node: N,
  scene: SceneApi,
  placementFrame: Frame = IDENTITY_FRAME,
): PlanHandleProjection {
  const point = transformPoint(placementFrame, [...descriptor.placement.position(node, scene)])
  let enabled =
    descriptor.planProjection !== 'omit' &&
    (!('visible' in descriptor) || descriptor.visible?.(node, scene) !== false)
  let axis: readonly [number, number] | null = null
  if (descriptor.kind === 'extent') {
    const local =
      descriptor.dragAxis?.(node, scene) ??
      (descriptor.axis === 'x' ? [1, 0, 0] : descriptor.axis === 'y' ? [0, 1, 0] : [0, 0, 1])
    const rotated = descriptor.dragAxis
      ? ([...local] as [number, number, number])
      : direction(
          frame(
            [0, 0, 0],
            [
              ...(descriptor.placement.rotation?.(node, scene) ?? [
                0,
                descriptor.placement.rotationY?.(node, scene) ?? 0,
                0,
              ]),
            ],
          ),
          [...local] as [number, number, number],
        )
    const projected = direction(placementFrame, rotated)
    const length = Math.hypot(projected[0], projected[2])
    // `faceNormal` only stands the blade up; the axis itself still projects.
    enabled &&= length > 1e-8 && descriptor.shape !== 'radius'
    axis = length > 1e-8 ? [projected[0] / length, projected[2] / length] : null
  } else if (
    (descriptor.kind === 'angle' && descriptor.rotationPlane === 'node-normal') ||
    ((descriptor.kind === 'point' || descriptor.kind === 'action') &&
      descriptor.plane === 'node-normal')
  )
    enabled = false
  return { position: [point[0], point[2]], axis, enabled }
}
