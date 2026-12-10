import type { SurfaceHost } from '../registry/surface-host'
import { type DormerWallFace, dormerPointToWallFace } from '../schema/nodes/dormer'
import type { AnyNode } from '../schema/types'
export const dormerSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'dormer' }>> = {
  opening: {
    features: () => ['front', 'back', 'left', 'right'],
    coordinates: (node, feature, point) =>
      dormerPointToWallFace(node, feature as DormerWallFace, point),
    fields: (node, feature) => ({ dormerId: node.id, dormerFace: feature as DormerWallFace }),
  },
}
