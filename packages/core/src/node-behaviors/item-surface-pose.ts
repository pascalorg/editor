import type { SurfacePoseAdapter } from '../intent/surface-pose-adapters'
import { composeFrames, frame, matrixEuler } from '../procedural-items/spatial'
import type { AnyNode } from '../schema/types'
import { sceneRoles } from '../schema/types'

export const itemSurfacePose: SurfacePoseAdapter<Extract<AnyNode, { type: 'item' }>> = (
  _node,
  { binding, pose, normal, host },
) => {
  if (binding.pose === 'vertical' || Math.abs(normal[1]) >= 0.1) return
  // Catalog wall geometry is authored in XY with +Z facing out.
  const mounted = composeFrames(
    frame(pose.position, pose.rotation),
    frame([0, 0, 0], [-Math.PI / 2, 0, 0]),
  )
  const wallYaw = sceneRoles.wall.node(host) ? binding.wallYaw : undefined
  const result =
    wallYaw !== undefined ? composeFrames(mounted, frame([0, 0, 0], [0, wallYaw, 0])) : mounted
  // Keep the yaw canonical for plan editing, including turns past 90 degrees.
  if (wallYaw !== undefined && result.axes[1][1] > 1 - 1e-12) {
    const yaw = Math.atan2(-result.axes[0][2], result.axes[0][0])
    return { position: pose.position, rotation: [0, Math.abs(yaw) < 1e-12 ? 0 : yaw, 0] }
  }
  return {
    position: pose.position,
    rotation: matrixEuler([0, 1, 2].flatMap((i) => result.axes.map((axis) => axis[i]!))),
  }
}
