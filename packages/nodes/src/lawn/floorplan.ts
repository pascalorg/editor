import {
  distanceToBoundary,
  type FloorplanGeometry,
  floorplanGeometryMetadata,
  type GeometryContext,
  type LawnBuild,
  type LawnNode,
} from '@pascal-app/core'
import { buildVisibleLawn } from './render-build'
import { lawnStrokeInProgress } from './stroke-rebuild'

const ringPath = (ring: [number, number][]) => `M${ring.map(([x, z]) => `${x} ${z}`).join('L')}Z`

type Point = [number, number]
type LawnPlanSource = { polygons: LawnBuild['polygons']; blades: Point[]; flowers: Point[] }
/** While a stroke is painted the plan keeps the marks it had: one generator run a stroke, not a sample. */
const painted = new Map<string, LawnPlanSource>()

function planSource(node: LawnNode, ctx?: Partial<GeometryContext>): LawnPlanSource | null {
  const held = lawnStrokeInProgress(node.id)
  if (!held) painted.delete(node.id)
  const kept = held ? painted.get(node.id) : undefined
  if (kept) return kept
  const built = buildVisibleLawn(node, ctx)
  if (!built) return null
  const blades: Point[] = []
  const stride = Math.max(1, Math.ceil(built.blades.count / 64))
  for (let index = 0; index < built.blades.count; index += stride)
    blades.push([
      built.blades.rootHeight[index * 4] ?? 0,
      built.blades.rootHeight[index * 4 + 2] ?? 0,
    ])
  const flowers: Point[] = []
  const flowerStride = Math.max(1, Math.ceil(built.flowers.count / 24))
  for (let head = 0; head < built.flowers.count; head += flowerStride) {
    const start = head ? (built.flowers.headIndexEnds[head - 1] ?? 0) : 0
    const first = (built.flowers.indices[start] ?? 0) * 3
    const second = (built.flowers.indices[start + 1] ?? 0) * 3
    flowers.push([
      ((built.flowers.positions[first] ?? 0) + (built.flowers.positions[second] ?? 0)) / 2,
      ((built.flowers.positions[first + 2] ?? 0) + (built.flowers.positions[second + 2] ?? 0)) / 2,
    ])
  }
  const source = { polygons: built.polygons, blades, flowers }
  if (held) painted.set(node.id, source)
  return source
}

export function buildLawnFloorplan(
  node: LawnNode,
  ctx?: Partial<GeometryContext>,
): FloorplanGeometry | null {
  const built = planSource(node, ctx)
  if (!built?.polygons.length) return null
  const view = ctx?.viewState
  const marked = view?.selected || view?.highlighted
  const body: FloorplanGeometry = {
    kind: 'path',
    d: built.polygons
      .map((polygon) => [polygon.outer, ...polygon.holes].map(ringPath).join(''))
      .join(''),
    fillRule: 'evenodd',
    fill: marked ? (view?.palette?.selectedFill ?? '#dbeafe') : node.color,
    fillOpacity: 0.55,
    stroke: marked ? (view?.palette?.selectedStroke ?? '#0ea5e9') : '#526443',
    strokeWidth: 1.2,
    vectorEffect: 'non-scaling-stroke',
    strokeLinejoin: 'round',
    metadata: floorplanGeometryMetadata({ annotationObstacle: 'outline' }),
  }
  const marks: FloorplanGeometry[] = []
  for (const [x, z] of built.blades)
    marks.push({
      kind: 'circle',
      cx: x,
      cy: z,
      r: Math.min(0.025, distanceToBoundary(built.polygons, [x, z]) / 2),
      fill: '#3f5c2e',
      stroke: 'none',
      pointerEvents: 'none',
    })
  for (const [x, z] of built.flowers)
    marks.push({
      kind: 'circle',
      cx: x,
      cy: z,
      r: Math.min(0.04, distanceToBoundary(built.polygons, [x, z]) / 2),
      fill: '#eee8cb',
      stroke: 'none',
      pointerEvents: 'none',
    })
  return {
    kind: 'group',
    children: [body, ...marks],
  }
}
