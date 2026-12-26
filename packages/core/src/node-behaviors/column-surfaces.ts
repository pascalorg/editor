import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'

export const columnSurfaceHost: SurfaceHost<import('../schema/nodes/column').ColumnNode> = {
  topFields: ['height'],
  features: (node, get) => {
    return ['top']
  },
  evaluate: (node, feature, u, v, get) => {
    return frame([u, node.height, v])
  },
}
