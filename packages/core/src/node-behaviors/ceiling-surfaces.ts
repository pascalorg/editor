import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const ceilingSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'ceiling' }>> = {
  features: (node, get) => {
    return ['underside']
  },
  evaluate: (node, feature, u, v, get) => {
    return frame([u, 0, -v], [Math.PI, 0, 0])
  },
  category: 'ceiling',
}
