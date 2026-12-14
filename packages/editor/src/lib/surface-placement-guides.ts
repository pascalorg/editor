import {
  type AnyNode,
  evaluateSurface,
  nodeRegistry,
  relativeSurfaceFrame,
  surfaceBoundary,
  worldPoses,
} from '@pascal-app/core'
import { frame, transformPoint, type Vec3 } from '@pascal-app/core/procedural-items'
import type { OpeningGuide3D } from '../store/use-opening-guides'

/** One analytical guide producer for every bound surface placement. */
export function surfacePlacementGuides(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): OpeningGuide3D[] {
  if (!('surfaceBinding' in node) || !node.surfaceBinding) return []
  const binding = node.surfaceBinding,
    host = nodes[binding.target]
  if (!host) return []
  const origin = evaluateSurface(host, binding.feature, 0, 0, (id) => nodes[id])
  const center = relativeSurfaceFrame(
    evaluateSurface(host, binding.feature, binding.u, binding.v, (id) => nodes[id]),
    origin,
  ).position
  const bounds = surfaceBoundary(host, binding.feature, (id) => nodes[id]).map(
    (p) => relativeSurfaceFrame(frame(p), origin).position,
  )
  const poses = worldPoses(nodes, { explicitParents: true })
  let building = node.parentId ? nodes[node.parentId] : undefined
  while (building && building.type !== 'building')
    building = building.parentId ? nodes[building.parentId] : undefined
  const destination = building ? poses.pose(building.id) : null
  const hostPose = poses.pose(host.id) ?? frame([0, 0, 0])
  const point = (x: number, z: number): Vec3 =>
    relativeSurfaceFrame(
      frame(transformPoint(hostPose, transformPoint(origin, [x, 0.035, z]))),
      destination ?? frame([0, 0, 0]),
    ).position
  const footprint = (n: AnyNode) => {
    const box = nodeRegistry.get(n.type)?.capabilities?.alignmentFootprint?.(n, nodes)
    if (box?.shape !== 'box') return [0, 0]
    const angle =
      'surfaceBinding' in n && n.surfaceBinding?.pose === 'normal'
        ? (n.surfaceRotation ?? 0)
        : box.rotation[1] - Math.atan2(-origin.axes[0][2], origin.axes[0][0])
    const c = Math.abs(Math.cos(angle)),
      s = Math.abs(Math.sin(angle))
    return [
      (c * box.dimensions[0] + s * box.dimensions[2]) / 2,
      (s * box.dimensions[0] + c * box.dimensions[2]) / 2,
    ]
  }
  const half = footprint(node)
  const guides: OpeningGuide3D[] = []
  const dimension = (id: string, from: Vec3, to: Vec3) => {
    const value = Math.hypot(...from.map((v, i) => v - to[i]!))
    if (value > 0.02) guides.push({ kind: 'dimension', id, from, to, value })
  }
  for (const axis of [0, 2] as const) {
    const other = axis === 0 ? 2 : 0
    const halfSize = half[axis === 0 ? 0 : 1]!
    const intersections: number[] = []
    for (let i = 0; i < bounds.length; i++) {
      const a = bounds[i]!,
        b = bounds[(i + 1) % bounds.length]!
      if (a[other] > center[other] === b[other] > center[other]) continue
      intersections.push(
        a[axis] + ((b[axis] - a[axis]) * (center[other] - a[other])) / (b[other] - a[other]),
      )
    }
    const at = (along: number) => (axis === 0 ? point(along, center[2]) : point(center[0], along))
    for (const sign of [-1, 1]) {
      const boundary = intersections
        .filter((v) => sign * (v - center[axis]) >= 0)
        .sort((a, b) => sign * (a - b))[0]
      if (boundary !== undefined)
        dimension(`edge:${axis}:${sign}`, at(center[axis] + sign * halfSize), at(boundary))
    }
    const siblings =
      'children' in host
        ? host.children.flatMap((id) => {
            const sibling = nodes[id]
            if (
              !sibling ||
              sibling.id === node.id ||
              !('surfaceBinding' in sibling) ||
              sibling.surfaceBinding?.target !== host.id ||
              sibling.surfaceBinding.feature !== binding.feature
            )
              return []
            const b = sibling.surfaceBinding
            const local = relativeSurfaceFrame(
              evaluateSurface(host, b.feature, b.u, b.v, (id) => nodes[id]),
              origin,
            ).position
            if (Math.abs(local[other] - center[other]) > 0.08) return []
            guides.push({
              kind: 'align-line',
              id: `align:${axis}:${id}`,
              from: point(center[0], center[2]),
              to: point(local[0], local[2]),
            })
            return [{ coordinate: local[axis], half: footprint(sibling)[axis === 0 ? 0 : 1]! }]
          })
        : []
    const left = siblings
      .filter((s) => s.coordinate < center[axis])
      .sort((a, b) => b.coordinate - a.coordinate)[0]
    const right = siblings
      .filter((s) => s.coordinate > center[axis])
      .sort((a, b) => a.coordinate - b.coordinate)[0]
    if (left && right) {
      const a = center[axis] - halfSize - left.coordinate - left.half,
        b = right.coordinate - right.half - center[axis] - halfSize
      if (a > 0 && Math.abs(a - b) < 0.03)
        for (const [i, coordinate] of [
          (center[axis] - halfSize + left.coordinate + left.half) / 2,
          (center[axis] + halfSize + right.coordinate - right.half) / 2,
        ].entries())
          guides.push({
            kind: 'badge',
            id: `spacing:${axis}:${i}`,
            at: at(coordinate),
            value: (a + b) / 2,
          })
    }
  }
  return guides
}
