import type { FloorOpeningNode, FloorplanGeometry, GeometryContext } from '@pascal-app/core'

const COLOR = '#f59e0b'

export type Ring = [number, number][]

/** A stair's or lift's opening, which keeps following it. */
export function isOwnedOpening(node: FloorOpeningNode): boolean {
  return (node.source === 'stair' || node.source === 'elevator') && !!node.ownerId
}

/**
 * A floor opening on the plan: a dashed amber outline (the void the surfaces
 * around it show). Its corners and sides are the kind's `handles`.
 */
export function buildFloorOpeningFloorplan(
  node: FloorOpeningNode,
  ctx: GeometryContext,
): FloorplanGeometry | null {
  const owned = isOwnedOpening(node)
  const polygon = node.polygon
  if (polygon.length < 3) return null
  const selected = ctx.viewState?.selected ?? false
  const d = `M ${polygon.map(([x, z]) => `${x} ${z}`).join(' L ')} Z`
  const children: FloorplanGeometry[] = [
    {
      kind: 'path',
      d,
      fill: COLOR,
      fillOpacity: selected ? 0.22 : 0.1,
      stroke: COLOR,
      strokeWidth: selected ? 0.04 : 0.03,
      strokeOpacity: 0.95,
      strokeDasharray: '0.12 0.08',
      // What stands in an opening is picked through it: the opening itself by its edge.
      ...(owned ? { pointerEvents: 'none' as const } : {}),
    },
  ]
  if (owned && !selected)
    polygon.forEach(([x1, y1], i) => {
      const [x2, y2] = polygon[(i + 1) % polygon.length]!
      children.push({ kind: 'hit-line', x1, y1, x2, y2, strokeWidthPx: 10 })
    })
  return { kind: 'group', children }
}
