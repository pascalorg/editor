import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'

export const slabSurfaceHost: SurfaceHost<import('../schema/nodes/slab').SlabNode> = {
  features: (node, get) => {
    return ['top']
  },
  evaluate: (node, feature, u, v, get) => {
    return frame([u, node.elevation, v])
  },
  supportScope: 'building',
  category: 'floor',
}
