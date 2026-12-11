import { placementHitHost, surfaceFeatures } from '../intent/surfaces'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const cabinetModuleSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'cabinet-module' }>> = {
  hit: (hit, point, nodes, opening) => {
    if (!hit.parentId) return { host: hit }
    const host = nodes[hit.parentId]
    const feature = `countertop:${hit.id}`
    if (host && surfaceFeatures(host, (id) => nodes[id]).includes(feature)) {
      const selected = placementHitHost(host, point, nodes, opening)
      return { host, feature: selected.feature?.startsWith('bar:') ? selected.feature : feature }
    }
    return { host: hit }
  },
}
