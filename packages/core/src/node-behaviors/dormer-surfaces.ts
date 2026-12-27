import type { SurfaceHost } from '../registry/surface-host'
import {
  type DormerWallFace,
  dormerPointToWallFace,
  getDormerWallFaceFrame,
} from '../schema/nodes/dormer'
import type { AnyNode } from '../schema/types'
export const dormerSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'dormer' }>> = {
  opening: {
    features: () => ['front', 'back', 'left', 'right'],
    coordinates: (node, feature, point) =>
      dormerPointToWallFace(node, feature as DormerWallFace, point),
    evaluate: (node, feature, u, v) => {
      const { origin, yaw } = getDormerWallFaceFrame(node, feature as DormerWallFace)
      const tangent: [number, number, number] = [Math.cos(yaw), 0, -Math.sin(yaw)]
      const normal: [number, number, number] = [Math.sin(yaw), 0, Math.cos(yaw)]
      return {
        position: [origin[0] + u * tangent[0], origin[1] + v, origin[2] + u * tangent[2]],
        axes: [tangent, normal, [0, -1, 0]],
      }
    },
    fields: (node, feature) => ({ dormerId: node.id, dormerFace: feature as DormerWallFace }),
  },
}
