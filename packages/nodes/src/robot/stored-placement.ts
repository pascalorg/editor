import type { RobotNode } from '@pascal-app/core'

const finite = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

/**
 * Where a robot stands, read from what is stored: its position and yaw, each component a finite
 * number or 0. A stored node is not parsed when a scene opens, so `position: null` or a string
 * yaw must not stop the plan, the footprint, the drawing or the inspector; `verify_scene` reports
 * the stored value.
 */
export function robotPlacement(node: Pick<RobotNode, 'position' | 'rotation'>): {
  position: [number, number, number]
  rotation: number
} {
  const position = (node as { position?: unknown }).position
  const at = Array.isArray(position) ? position : []
  return {
    position: [finite(at[0]), finite(at[1]), finite(at[2])],
    rotation: finite((node as { rotation?: unknown }).rotation),
  }
}
