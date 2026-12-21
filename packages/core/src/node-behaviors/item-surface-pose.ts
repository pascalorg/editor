import type { SurfacePoseAdapter } from '../intent/surface-pose-adapters'
import { composeFrames, frame, matrixEuler } from '../procedural-items/spatial'
import type { AnyNode } from '../schema/types'

export const itemSurfacePose: SurfacePoseAdapter<Extract<AnyNode, { type: 'item' }>> = (
  _node,
  { pose, normal },
) => {
  if (Math.abs(normal[1]) >= 0.1) return
  // Catalog wall geometry is authored in XY with +Z facing out.
  const mounted = composeFrames(
    frame(pose.position, pose.rotation),
    frame([0, 0, 0], [-Math.PI / 2, 0, 0]),
  )
  return {
    position: pose.position,
    rotation: matrixEuler([0, 1, 2].flatMap((i) => mounted.axes.map((axis) => axis[i]!))),
  }
}
