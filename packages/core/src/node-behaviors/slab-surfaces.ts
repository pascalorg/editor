import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const slabSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'slab' }>> = {
  features: (node, get) => {
    return ['top']
  },
  evaluate: (node, feature, u, v, get) => {
    return frame([u, node.elevation, v])
  },
  supportScope: 'building',
  category: 'floor',
}
