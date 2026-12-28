import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'
import { resolveGutterOutletById } from '../systems/roof/outlet-lookup'

/** A gutter run sits on its host's eave: a hit on it lands on that host's surface. */
export const gutterSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'gutter' }>> = {
  category: 'roof',
  offers: (_gutter, feature) =>
    feature === 'run'
      ? { dim: 'curve', facing: 'slope', takes: ['runoff'], carries: true }
      : { dim: 'curve', takes: [], carries: true },
  features: (gutter) => ['run', ...gutter.outlets.map((o) => `outlet:${o.id}`)],
  evaluate: (gutter, feature, u) => {
    const outlet = feature.startsWith('outlet:')
      ? resolveGutterOutletById(gutter, feature.slice(7))
      : null
    if (outlet) return frame([outlet.x, outlet.y, outlet.z], [0, 0, 0])
    if (feature !== 'run') throw Error('Unavailable gutter outlet')
    const arc = gutter.arc
    if (!arc) return frame([u, 0, 0], [0, 0, 0])
    const angle = (u - arc.centerX) / ((Math.sign(arc.centerZ) || 1) * arc.radius)
    return frame(
      [arc.centerX + arc.centerZ * Math.sin(angle), 0, arc.centerZ * (1 - Math.cos(angle))],
      [0, -angle, 0],
    )
  },
  // Along the run from its middle (its arc length when it follows a curved eave), and across it from
  // the middle of the trough.
  coordinates: (gutter, feature, point, get, evaluate) => {
    if (feature !== 'run') {
      const [x, y, z] = evaluate(gutter, feature, 0, 0, get).position
      return { u: point[0] - x, v: point[2] - z, offset: point[1] - y }
    }
    const middle = gutter.size / 2
    const arc = gutter.arc
    if (!arc || arc.radius <= 0) return { u: point[0], v: point[2] - middle, offset: point[1] }
    const sign = Math.sign(arc.centerZ) || 1
    const dx = point[0] - arc.centerX
    const dz = arc.centerZ - point[2]
    return {
      u: arc.centerX + Math.atan2(sign * dx, sign * dz) * sign * arc.radius,
      v: arc.centerZ - sign * Math.hypot(dx, dz) - middle,
      offset: point[1],
    }
  },
  boundary: (gutter, feature, get, evaluate) =>
    feature === 'run'
      ? [-gutter.length / 2, gutter.length / 2].map(
          (u) => evaluate(gutter, feature, u, 0, get).position,
        )
      : undefined,
  hit: (gutter, { nodes, parentHit }) => {
    const host = gutter.parentId ? nodes[gutter.parentId] : undefined
    return host ? parentHit(host) : { host: gutter }
  },
}
