import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const columnSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'column' }>> = {
  features: (node, get) => {
    return ['top']
  },
  evaluate: (node, feature, u, v, get) => {
    return frame([u, node.height, v])
  },
}
