import {
  type CeilingNode,
  cutterContextNodes,
  type FloorplanGeometry,
  type FloorplanPoint,
  type GeometryContext,
  hostedCutterHoles,
  roomCeilingSuppressed,
} from '@pascal-app/core'

/**
 * Stage C floor-plan builder for ceiling. Dashed boundary (ceilings sit
 * above the slab); when selected, mounts the same boundary editor as
 * slab — vertex + midpoint + edge handles on the outer ring AND every
 * hole, with `holeIndex` carried in the handle payloads.
 */
export function buildCeilingFloorplan(
  node: CeilingNode,
  ctx: GeometryContext,
): FloorplanGeometry | null {
  const nodes = cutterContextNodes(node, ctx)
  if (roomCeilingSuppressed(node, ctx.sceneNodes ?? nodes)) return null
  const polygon = node.polygon
  if (!polygon || polygon.length < 3) return null

  const view = ctx.viewState
  const palette = view?.palette
  const isSelected = view?.selected ?? false
  const isHighlighted = view?.highlighted ?? false
  const showSelectedChrome = isSelected || isHighlighted

  const outer: FloorplanPoint[] = polygon.map(([x, z]) => [x, z] as FloorplanPoint)

  const ring = (points: FloorplanPoint[]) => {
    const [first, ...rest] = points
    if (!first) return ''
    return [`M ${first[0]} ${first[1]}`, ...rest.map(([x, y]) => `L ${x} ${y}`), 'Z'].join(' ')
  }

  const segments: string[] = [ring(outer)]
  const holes = node.holes ?? []
  for (const hole of [...holes, ...hostedCutterHoles(node, nodes)]) {
    if (hole.length < 3) continue
    segments.push(ring(hole.map(([x, z]) => [x, z] as FloorplanPoint)))
  }

  const stroke = showSelectedChrome && palette ? palette.selectedStroke : '#94a3b8'

  const children: FloorplanGeometry[] = [
    {
      kind: 'path',
      d: segments.join(' '),
      fill: 'none',
      stroke,
      strokeWidth: showSelectedChrome ? 0.04 : 0.03,
      strokeDasharray: '0.15 0.1',
      opacity: showSelectedChrome ? 0.95 : 0.7,
    },
  ]

  return { kind: 'group', children }
}
