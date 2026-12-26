import {
  type AnyNodeId,
  type FloorOpeningNode,
  type FloorplanGeometry,
  type GeometryContext,
  type MultiPolygon,
  openingOwner,
  openingWithin,
} from '@pascal-app/core'

const COLOR = '#f59e0b'

export type Ring = [number, number][]

/** Open to below, as the plan shows it whatever opened the floor: a dashed amber outline. */
export function openToBelow(rings: readonly Ring[], selected = false) {
  return {
    kind: 'path',
    d: rings.map((ring) => `M ${ring.map(([x, z]) => `${x} ${z}`).join(' L ')} Z`).join(' '),
    ...(rings.length > 1 ? { fillRule: 'evenodd' as const } : {}),
    fill: COLOR,
    fillOpacity: selected ? 0.22 : 0.1,
    stroke: COLOR,
    strokeWidth: selected ? 0.04 : 0.03,
    strokeOpacity: 0.95,
    strokeDasharray: '0.12 0.08',
  } satisfies FloorplanGeometry
}

/**
 * A floor opening on the plan: a dashed amber outline (the void the surfaces
 * around it show). Its corners and sides are the kind's `handles`.
 */
export function buildFloorOpeningFloorplan(
  node: FloorOpeningNode,
  ctx: GeometryContext,
): FloorplanGeometry | null {
  if (node.polygon.length < 3) return null
  const selected = ctx.viewState?.selected ?? false
  const owned = !!openingOwner(node, (id) => ctx.resolve(id as AnyNodeId))
  // One in hand shows the outline its corners are on.
  const rings =
    selected || !ctx.levelData
      ? [node.polygon]
      : openingWithin(node.polygon, ctx.levelData as MultiPolygon)
  const children: FloorplanGeometry[] = [
    {
      ...openToBelow(rings, selected),
      // What stands in an opening is picked through it: the opening itself by its edge.
      ...(owned ? { pointerEvents: 'none' as const } : {}),
    },
  ]
  if (owned && !selected)
    for (const ring of rings)
      ring.forEach(([x1, y1], i) => {
        const [x2, y2] = ring[(i + 1) % ring.length]!
        children.push({ kind: 'hit-line', x1, y1, x2, y2, strokeWidthPx: 10 })
      })
  return { kind: 'group', children }
}
