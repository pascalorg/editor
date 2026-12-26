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
  /** The direction in plan of an extent, a point that moves along one line, or an action's arrow. */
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
  const along = descriptor.kind === 'point' && descriptor.axis && !descriptor.mover
  // An action's arrow lies along its local +X; upright, it has no direction to show in plan.
  const arrow =
    descriptor.kind === 'action' && (descriptor.shape ?? 'arrow') === 'arrow' && !descriptor.plane
  if (descriptor.kind === 'extent' || along || arrow) {
    const dragAxis = descriptor.kind === 'extent' ? descriptor.dragAxis?.(node, scene) : undefined
    const local =
      dragAxis ??
      (descriptor.kind === 'action' || descriptor.axis === 'x'
        ? [1, 0, 0]
        : descriptor.axis === 'y'
          ? [0, 1, 0]
          : [0, 0, 1])
    const { placement } = descriptor
    const turn = 'rotation' in placement ? placement.rotation?.(node, scene) : undefined
    const rotated = dragAxis
      ? ([...local] as [number, number, number])
      : direction(
          frame([0, 0, 0], turn ? [...turn] : [0, placement.rotationY?.(node, scene) ?? 0, 0]),
          [...local] as [number, number, number],
        )
    const projected = direction(placementFrame, rotated)
    const length = Math.hypot(projected[0], projected[2])
    // `faceNormal` only stands the blade up; the axis itself still projects.
    enabled &&=
      arrow || (length > 1e-8 && !('shape' in descriptor && descriptor.shape === 'radius'))
    axis = length > 1e-8 ? [projected[0] / length, projected[2] / length] : null
  } else if (descriptor.kind === 'angle' && descriptor.rotationAxis) {
    const axis = direction(placementFrame, [...descriptor.rotationAxis(node, scene)])
    enabled &&= Math.hypot(axis[0], axis[2]) < 1e-4 && Math.abs(axis[1]) > 1e-4
  } else if (
    (descriptor.kind === 'angle' && descriptor.rotationPlane === 'node-normal') ||
    ((descriptor.kind === 'point' || descriptor.kind === 'action') &&
      descriptor.plane === 'node-normal')
  )
    enabled = false
  return { position: [point[0], point[2]], axis, enabled }
}
