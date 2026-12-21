import {
  relativeSurfaceFrame,
  roofSurfaceMembers,
  surfaceCoordinates,
  surfaceFeatures,
} from '../intent/surfaces'
import { openingHostCoordinates, openingHostFeatures } from '../lib/opening-placement'
import { frame, IDENTITY_FRAME } from '../procedural-items/spatial'
import { worldPoses } from '../procedural-items/world-pose'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const roofSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'roof' }>> = {
  hit: (hit, point, nodes, opening) => {
    const poses = worldPoses(nodes, { explicitParents: true, builtinOnly: true })
    let best: AnyNode | undefined
    let distance = Infinity
    for (const candidate of roofSurfaceMembers(hit, (id) => nodes[id])) {
      const id = candidate.id
      const at = relativeSurfaceFrame(frame(point), poses.pose(id) ?? IDENTITY_FRAME).position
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
  members: (host, get) => host.children.map(get).filter((node): node is AnyNode => !!node),
}
