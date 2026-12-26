import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const levelSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'level' }>> = {
  supportScope: 'building',
  category: 'floor',
  ground: true,
}
