import type { SurfacePoseAdapter } from '../intent/surface-pose-adapters'
import { ceilingSeatY } from '../lib/geometry-script-node'
import { flushMountRotation, mountsFlush } from '../lib/geometry-surfaces'
import type { Vec3 } from '../procedural-items/recipe'
import { composeFrames, frame, matrixEuler } from '../procedural-items/spatial'
import { getScaledDimensions } from '../schema/nodes/item'
import type { AnyNode } from '../schema/types'
import { sceneRoles } from '../schema/types'

export const itemSurfacePose: SurfacePoseAdapter<Extract<AnyNode, { type: 'item' }>> = (
  node,
  { binding, pose, normal, host },
) => {
  if (binding.pose === 'vertical') return
  if (normal[1] < -0.9) {
    // Made as it hangs: it stays upright under the face, and only its yaw follows it. What
    // mounts flush lies along the face instead.
    const [side, out] = frame(pose.position, pose.rotation).axes
    const yaw = Math.atan2(side[2], side[0]) || 0
    const flush = mountsFlush(node.asset)
    const up = flush ? out.map((n) => -n) : [0, 1, 0]
    const seat = ceilingSeatY(node, getScaledDimensions(node)[1])
    return {
      position: pose.position.map((n, i) => n + up[i]! * seat) as Vec3,
      rotation: flush ? (flushMountRotation(out, yaw).map((n) => n || 0) as Vec3) : [0, yaw, 0],
    }
  }
  if (Math.abs(normal[1]) >= 0.1) return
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
