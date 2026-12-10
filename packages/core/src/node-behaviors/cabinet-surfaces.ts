import { countertopSurfaces, evaluateSurface, relativeSurfaceFrame } from '../intent/surfaces'
import { frame, IDENTITY_FRAME } from '../procedural-items/spatial'
import { worldPoses } from '../procedural-items/world-pose'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const cabinetSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'cabinet' }>> = {
  features: (node, get) => {
    return countertopSurfaces(node, get).map((s) => s.feature)
  },
  evaluate: (node, feature, u, v, get) => {
    return frame([u, countertopSurfaces(node, get).find((s) => s.feature === feature)!.height, v])
  },
  boundary: (node, feature, get) => {
    const surface = countertopSurfaces(node, get).find((s) => s.feature === feature)
    return surface
      ? [
          [surface.minX, surface.minZ],
          [surface.maxX, surface.minZ],
          [surface.maxX, surface.maxZ],
          [surface.minX, surface.maxZ],
        ].map(([u, v]) => evaluateSurface(node, feature, u!, v!, get).position)
      : []
  },
  hit: (hit, point, nodes, opening) => {
    const poses = worldPoses(nodes, { explicitParents: true, builtinOnly: true })
    const local = relativeSurfaceFrame(frame(point), poses.pose(hit.id) ?? IDENTITY_FRAME).position
    let feature: string | undefined
    let distance = Infinity
    let centerDistance = Infinity
    for (const surface of countertopSurfaces(hit, (id) => nodes[id])) {
      const score = Math.hypot(
        Math.max(0, surface.minX - local[0], local[0] - surface.maxX),
        local[1] - surface.height,
        Math.max(0, surface.minZ - local[2], local[2] - surface.maxZ),
      )
      const member = nodes[surface.feature.slice('countertop:'.length)]
      const center =
        member && 'position' in member
          ? Math.hypot(local[0] - member.position[0], local[2] - member.position[2])
          : 0
      if (score < distance || (score === distance && center < centerDistance)) {
        distance = score
        centerDistance = center
        feature = surface.feature
      }
    }
    return { host: hit, feature }
  },
}
