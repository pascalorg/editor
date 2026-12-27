import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const buildingSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'building' }>> = {
  supportScope: 'building',
  category: 'floor',
  ground: true,
}
