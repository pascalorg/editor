import type { SurfacePoseAdapter } from '../intent/surface-pose-adapters'
import { frame } from '../procedural-items/spatial'
import type { AnyNode } from '../schema/types'

export const ductTerminalSurfacePose: SurfacePoseAdapter<
  Extract<AnyNode, { type: 'duct-terminal' }>
> = (_node, { pose, unturned }) => {
  const oriented = frame(pose.position, unturned().rotation)
  return {
    position: pose.position,
    rotation: Math.atan2(-oriented.axes[0][2], oriented.axes[0][0]),
  }
}
