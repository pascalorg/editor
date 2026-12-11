import { evaluateSurface } from '../intent/surfaces'
import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const itemSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'item' }>> = {
  features: (node, get) => {
    return !node.source && node.asset.surface ? ['top'] : []
  },
  evaluate: (node, feature, u, v, get) => {
    return frame([u, node.asset.surface!.height * node.scale[1], v])
  },
  boundary: (node, feature, get) => {
    if (!node.asset.surface) return []
    const [width, , depth] = node.asset.dimensions.map((n, i) => n * node.scale[i]!)
    return [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ].map(
      ([u, v]) =>
        evaluateSurface(node, feature, (u! * width!) / 2, (v! * depth!) / 2, get).position,
    )
  },
}
