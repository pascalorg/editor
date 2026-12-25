import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const cabinetModuleSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'cabinet-module' }>> = {
  hit: (hit, { nodes, surfaceFeatures, parentHit }) => {
    if (!hit.parentId) return { host: hit }
    const host = nodes[hit.parentId]
    const feature = `countertop:${hit.id}`
    if (host && surfaceFeatures(host, (id) => nodes[id]).includes(feature)) {
      const selected = parentHit(host)
      return { host, feature: selected.feature?.startsWith('bar:') ? selected.feature : feature }
    }
    return { host: hit }
  },
}
