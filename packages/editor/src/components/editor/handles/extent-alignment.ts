import {
  type AnyNode,
  type AnyNodeId,
  type ExtentHandle,
  type SceneApi,
  worldPoses,
} from '@pascal-app/core'

/**
 * Shared endpoint and axis-crossing alignment for horizontal extents. `centered` aligns the edge a
 * center-resize drag moves (half the value from the center) rather than the anchor-fixed one.
 */
export function alignExtent(
  descriptor: ExtentHandle<AnyNode>,
  initial: AnyNode,
  value: number,
  api: SceneApi,
  centered = false,
): number {
  if (descriptor.axis !== 'x' && descriptor.axis !== 'z') return value
  const nodes = api.nodes()
  const poses = worldPoses(nodes, { explicitParents: true })
  const own = poses.pose(initial.id)
  if (!own) return value
  const axis = descriptor.axis === 'x' ? 0 : 2
  const sign = descriptor.anchor === 'max' ? -1 : 1
  const direction = own.axes[axis].map((v) => v * sign)
  const current = descriptor.currentValue(initial)
  const centerAnchored = centered || descriptor.anchor === 'center'
  const along = centerAnchored ? value / 2 : value - current / 2
  const endpoint = own.position.map((v, i) => v + direction[i]! * along)
  const parent = initial.parentId ? nodes[initial.parentId as AnyNodeId] : undefined
  const container = parent?.parentId ? nodes[parent.parentId as AnyNodeId] : parent
  const ids = new Set([...(parent && 'children' in parent ? parent.children : [])])
  if (container && 'children' in container)
    for (const id of container.children) {
      const sibling = nodes[id as AnyNodeId]
      if (sibling && 'children' in sibling) for (const child of sibling.children) ids.add(child)
    }
  let best = value,
    distance = 0.1
  const consider = (point: readonly number[]) => {
    const t = point.reduce((sum, v, i) => sum + (v - own.position[i]!) * direction[i]!, 0)
    const perpendicular = Math.hypot(
      ...point.map((v, i) => v - own.position[i]! - t * direction[i]!),
    )
    const delta = Math.abs(t - along)
    if (perpendicular < 0.1 && delta < distance) {
      distance = delta
      best = centerAnchored ? t * 2 : t + current / 2
    }
  }
  for (const id of ids) {
    const node = nodes[id as AnyNodeId]
    if (!node || node.id === initial.id || !('position' in node)) continue
    const pose = poses.pose(id)
    if (!pose) continue
    for (const [a, size] of [
      [0, 'length' in node ? node.length : 'width' in node ? node.width : 0],
      [2, 'depth' in node ? node.depth : 0],
    ] as const) {
      if (typeof size !== 'number' || size <= 0) continue
      const d = pose.axes[a]
      for (const end of [-1, 1])
        consider(pose.position.map((v, i) => v + ((end * size) / 2) * d[i]!))
      const cross = direction[0]! * d[2] - direction[2]! * d[0]
      if (Math.abs(cross) < 1e-3 || Math.abs(pose.position[1] - endpoint[1]!) > 0.1) continue
      const dx = pose.position[0] - own.position[0],
        dz = pose.position[2] - own.position[2]
      const t = (dx * d[2] - dz * d[0]) / cross
      const q = (dx * direction[2]! - dz * direction[0]!) / cross
      if (Math.abs(q) <= size / 2 + 1.5) consider(own.position.map((v, i) => v + t * direction[i]!))
    }
  }
  return best
}
