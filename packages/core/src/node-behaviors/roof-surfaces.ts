import { roofSurfaceMembers } from '../intent/surfaces'
import type { SurfaceHost } from '../registry/surface-host'
import { isNativeRoof } from '../schema/element-base-kinds'
import type { AnyNode } from '../schema/types'
import { segmentUnderside } from './roof-segment-surfaces'

/** How far off a covering a hit on its rendered triangles can be. */
const ON_COVERING = 1e-3

export const roofSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'roof' }>> = {
  hit: (
    hit,
    {
      nodes,
      opening,
      localPoint,
      surfaceFeatures,
      surfaceCoordinates,
      openingHostFeatures,
      openingHostCoordinates,
      roofCoveringSeat,
    },
  ) => {
    let best: AnyNode | undefined
    let distance = Infinity
    // The segment whose covering was hit: a thick deck stands well over its structure, where the
    // bare structure of another segment can be the nearer.
    if (!opening && isNativeRoof(hit))
      for (const candidate of roofSurfaceMembers(hit, (id) => nodes[id])) {
        const at = localPoint(candidate.id)
        const seat = roofCoveringSeat(hit, candidate, [at[0], at[2]], nodes)
        if (seat.status !== 'supported') continue
        const d = Math.abs(seat.value.position[1] - at[1])
        if (d < distance && d <= ON_COVERING) {
          distance = d
          best = candidate
        }
      }
    if (best) return { host: best }
    for (const candidate of roofSurfaceMembers(hit, (id) => nodes[id])) {
      const at = localPoint(candidate.id)
      const margin = candidate.wallThickness + candidate.overhang + 0.1
      if (
        Math.abs(at[0]) > candidate.width / 2 + margin ||
        Math.abs(at[2]) > candidate.depth / 2 + margin
      )
        continue
      const features = opening
        ? openingHostFeatures(candidate)
        : surfaceFeatures(candidate).filter((f) => f.startsWith('slope:'))
      for (const feature of features) {
        const d = opening
          ? Math.abs(openingHostCoordinates(candidate, feature, at)[2])
          : Math.abs(surfaceCoordinates(candidate, feature, at).offset)
        if (d < distance) {
          distance = d
          best = candidate
        }
      }
    }
    return { host: best ?? hit }
  },
  underside: (host, get) =>
    roofSurfaceMembers(host, get).flatMap((segment) => segmentUnderside(segment, get)),
  members: (host, get) => host.children.map(get).filter((node): node is AnyNode => !!node),
}
