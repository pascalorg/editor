import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'
import {
  getFenceCenterlineFrameAt,
  getFenceCenterlineLength,
} from '../systems/fence/fence-centerline'
import { projectPointToFence } from '../systems/fence/fence-features'
export const fenceSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'fence' }>> = {
  offers: () => ({ dim: 'curve', takes: ['passage'], carries: true }),
  opening: {
    features: () => ['centerline'],
    coordinates: (node, feature, point) => {
      const hit = projectPointToFence(node, [point[0], point[2]])
      const at = getFenceCenterlineFrameAt(
        node,
        hit.center / Math.max(getFenceCenterlineLength(node), 0.001),
      )
      const signed =
        (point[0] - at.point.x) * -at.tangent.y + (point[2] - at.point.y) * at.tangent.x
      return [hit.center, point[1], Math.sign(signed || 1) * hit.distance]
    },
    evaluate: (node, _feature, u, v) => {
      const length = Math.max(getFenceCenterlineLength(node), 0.001)
      const at = getFenceCenterlineFrameAt(node, Math.max(0, Math.min(1, u / length)))
      return {
        position: [at.point.x, v, at.point.y],
        axes: [
          [at.tangent.x, 0, at.tangent.y],
          [-at.tangent.y, 0, at.tangent.x],
          [0, -1, 0],
        ],
      }
    },
    distance: (node, point) =>
      projectPointToFence(node, [point[0], point[2]])?.distance ?? Infinity,
  },
}
