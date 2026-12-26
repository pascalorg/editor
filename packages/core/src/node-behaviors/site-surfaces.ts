import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const siteSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'site' }>> = {
  supportScope: 'site',
  category: 'floor',
  ground: true,
}
