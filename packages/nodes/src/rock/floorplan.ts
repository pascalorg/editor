import type { FloorplanGeometry, GeometryContext, RockNode } from '@pascal-app/core'

/** The footprint and its editing handles remain in Site metres in every drawing. */
export function buildRockFloorplan(node: RockNode, ctx: GeometryContext): FloorplanGeometry | null {
  const view = ctx.viewState
  const palette = view?.palette
  const selected = view?.selected ?? false
  const marked = selected || (view?.highlighted ?? false)
  const body: FloorplanGeometry = {
    kind: 'polygon',
    points: node.polygon.map(([x, z]): [number, number] => [x, z]),
    fill: marked ? (palette?.selectedFill ?? '#dbeafe') : '#b9b4aa',
    fillOpacity: 0.7,
    stroke: marked ? (palette?.selectedStroke ?? '#0ea5e9') : '#6f6a62',
    strokeWidth: 1.2,
    vectorEffect: 'non-scaling-stroke',
    strokeLinejoin: 'round',
  }
  return body
}
