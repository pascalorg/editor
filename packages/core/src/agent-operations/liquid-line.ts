import { LiquidLineNode } from '../schema'
import { matchingPortLinks, withPortPlacementLinks } from '../services/port-links'
import type { AgentOperation } from './types'

type Point = [number, number, number]

/** A parallel horizontal offset, preserving risers and limiting sharp miters. */
export function offsetPathHorizontal(path: readonly Point[], offset: number): Point[] {
  const sides = path.slice(1).map((point, i): [number, number] | null => {
    const previous = path[i]!
    const dx = point[0] - previous[0],
      dz = point[2] - previous[2]
    const length = Math.hypot(dx, dz)
    return length < 1e-9 ? null : [-dz / length, dx / length]
  })
  for (let i = 1; i < sides.length; i++) sides[i] ??= sides[i - 1] ?? null
  for (let i = sides.length - 2; i >= 0; i--) sides[i] ??= sides[i + 1] ?? null
  return path.map((point, i) => {
    const a = sides[Math.max(0, i - 1)] ?? [1, 0]
    const b = sides[Math.min(i, sides.length - 1)] ?? a
    const length = Math.hypot(a[0] + b[0], a[1] + b[1])
    const side = length < 1e-9 ? a : [(a[0] + b[0]) / length, (a[1] + b[1]) / length]
    const scale = offset / Math.max(0.25, side[0]! * a[0] + side[1]! * a[1])
    return [point[0] + side[0]! * scale, point[1], point[2] + side[1]! * scale]
  })
}

/** Trace the unbranched stored-link run on the selected side in one authored operation. */
export const addLiquidLineBeside: AgentOperation<{ linesetId: string; side?: 'left' | 'right' }> = (
  nodes,
  input,
) => {
  const start = nodes[input.linesetId]
  if (start?.type !== 'lineset') throw new Error('Select a lineset')
  const visited = new Set([start.id])
  let path: Point[] = start.path.map((p) => [...p])
  const grow = (atEnd: boolean) => {
    let current = start,
      port = atEnd ? 'end' : 'start'
    for (;;) {
      const links = matchingPortLinks(current, (id) => nodes[id]).filter(
        (link) =>
          link.mode === 'linked' &&
          link.port === port &&
          !visited.has(link.target as typeof start.id) &&
          nodes[link.target]?.type === 'lineset',
      )
      if (links.length !== 1) break
      const link = links[0]!,
        next = nodes[link.target]
      if (next?.type !== 'lineset' || next.parentId !== start.parentId) break
      visited.add(next.id)
      const points: Point[] = next.path.map((p) => [...p])
      if ((atEnd && link.targetPort === 'end') || (!atEnd && link.targetPort === 'start'))
        points.reverse()
      path = atEnd ? [...path, ...points.slice(1)] : [...points.slice(0, -1), ...path]
      current = next
      port = link.targetPort === 'start' ? 'end' : 'start'
    }
  }
  grow(true)
  grow(false)
  const offset =
    ((start.suctionDiameter * 0.0254) / 2 +
      (start.insulated ? 0.01 : 0) +
      0.05 +
      (0.375 * 0.0254) / 2) *
    (input.side === 'right' ? -1 : 1)
  const traced = offsetPathHorizontal(path, offset)
  const create = traced.slice(1).map((end, i) => ({
    node: LiquidLineNode.parse({
      parentId: start.parentId,
      path: [traced[i], end],
      diameter: start.liquidDiameter,
    }),
    parentId: start.parentId!,
  }))
  return {
    result: { ids: create.map(({ node }) => node.id) },
    changes: withPortPlacementLinks(nodes, { create }),
  }
}
