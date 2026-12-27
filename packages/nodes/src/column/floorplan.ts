import {
  type AnyNode,
  type ColumnNode,
  type FloorplanGeometry,
  type FloorplanPoint,
  floorplanGeometryMetadata,
  type GeometryContext,
  gridAxesOnLevel,
  profileRings,
  type StructuralGridNode,
  scriptImages,
} from '@pascal-app/core'
import { resolveStructuralGridReference } from '../structural-grid/coordination'
import { columnFootprintHalf } from './bounds'

// Offsets for the floor-plan selection arrows. Resize chevrons hug the
// footprint a hair off the rim; the rotate-arrow corner sits a bit
// further out so it doesn't crowd the resize arrows.
const RESIZE_ARROW_OFFSET = 0.12
const ROTATE_ARROW_CORNER_OFFSET = 0.22
const GRID_REFERENCE_OFFSET = 0.16
const GRID_REFERENCE_FONT_SIZE = 0.13

const ROUND_CROSS_SECTIONS = new Set<ColumnNode['crossSection']>([
  'round',
  'octagonal',
  'sixteen-sided',
])

export type ColumnFloorplanLevelData = {
  structuralGrids: StructuralGridNode[]
}

export function computeColumnFloorplanLevelData({
  siblings,
  nodes,
}: {
  siblings: readonly ColumnNode[]
  nodes: Record<string, AnyNode>
}): ColumnFloorplanLevelData {
  return {
    structuralGrids: gridAxesOnLevel(nodes, siblings[0]?.parentId),
  }
}

/**
 * Stage C floor-plan builder for column. Inlined from the legacy
 * `getColumnPlanFootprint` helper in `floorplan-panel.tsx`. The
 * footprint shape depends on `crossSection` (square / rectangular /
 * round / octagonal / sixteen-sided) and `supportStyle` (vertical /
 * a-frame / x-brace / etc.) — brace supports use a rotated rectangle
 * spanning the base spread; standalone columns use the shaft profile.
 *
 * When selected, switches to a themed accent stroke and emits the
 * orange move-handle dot, four perpendicular side move-arrows for
 * dragging the body, and a rotate-arrow at the front-right corner.
 */
export function buildColumnFloorplan(
  node: ColumnNode,
  ctx: GeometryContext,
): FloorplanGeometry | null {
  const points = getColumnFloorplanFootprint(node)
  if (points.length < 3) return null

  const view = ctx.viewState
  const palette = view?.palette
  const isSelected = view?.selected ?? false
  const isHighlighted = view?.highlighted ?? false
  const showSelectedChrome = isSelected || isHighlighted

  const hovered = view?.hovered ?? false
  const stroke = hovered
    ? (palette?.wallHoverStroke ?? '#38bdf8')
    : showSelectedChrome && palette
      ? palette.selectedStroke
      : '#374151'
  const fill = showSelectedChrome ? '#fed7aa' : '#9ca3af'
  // A scripted column draws its floor-plan image the way a catalog item does.
  const floorPlanUrl = scriptImages(node)?.floorPlan

  const body: FloorplanGeometry = {
    kind: 'polygon',
    points,
    // Transparent, not none: the body stays the hit target under the image.
    fill: floorPlanUrl ? 'transparent' : fill,
    stroke,
    strokeWidth: hovered ? 0.045 : showSelectedChrome ? 0.03 : 0.02,
    opacity: 0.92,
    metadata: floorplanGeometryMetadata({ annotationObstacle: 'bounds' }),
  }
  const children: FloorplanGeometry[] = node.children.length
    ? [
        // Occupied columns keep label bounds in the overlay without covering their children.
        {
          kind: 'polygon',
          points,
          fill: 'none',
          stroke: 'none',
          pointerEvents: 'none',
          metadata: body.metadata,
        },
        { ...body, metadata: undefined },
      ]
    : [body]
  if (floorPlanUrl && node.source) {
    const { min, max } = node.source.manifest.bounds
    const [cx, cz] = points
      .reduce((sum, [x, z]) => [sum[0] + x, sum[1] + z], [0, 0])
      .map((total) => total / points.length) as [number, number]
    children.push({
      kind: 'image',
      url: floorPlanUrl,
      center: [cx, cz],
      width: max[0] - min[0],
      height: max[2] - min[2],
      // The footprint turns by R(-rotation); the renderer's SVG rotate is R(+angle).
      rotation: -node.rotation,
    })
    // The selection ring goes back on top of the image.
    if (showSelectedChrome)
      children.push({ ...body, fill: 'none', pointerEvents: 'none', metadata: undefined })
  }
  const { halfX, halfZ } = columnFootprintHalf(node)
  const centerMarkHalf = Math.min(0.09, Math.max(0.035, Math.min(halfX, halfZ) * 0.45))
  const centerX = node.position[0]
  const centerZ = node.position[2]
  children.push(
    {
      kind: 'line',
      x1: centerX - centerMarkHalf,
      y1: centerZ - centerMarkHalf,
      x2: centerX + centerMarkHalf,
      y2: centerZ + centerMarkHalf,
      stroke,
      strokeWidth: 0.9,
      vectorEffect: 'non-scaling-stroke',
      pointerEvents: 'none',
      metadata: floorplanGeometryMetadata({ annotationRole: 'column-center' }),
    },
    {
      kind: 'line',
      x1: centerX - centerMarkHalf,
      y1: centerZ + centerMarkHalf,
      x2: centerX + centerMarkHalf,
      y2: centerZ - centerMarkHalf,
      stroke,
      strokeWidth: 0.9,
      vectorEffect: 'non-scaling-stroke',
      pointerEvents: 'none',
      metadata: floorplanGeometryMetadata({ annotationRole: 'column-center' }),
    },
  )
  // A framing post reads as a framing plan draws one: its own square (not its base's) crossed
  // corner to corner.
  if (node.role === 'post') {
    const square = getRotatedRectanglePolygon(
      { x: centerX, y: centerZ },
      node.width,
      node.depth,
      -node.rotation,
    )
    for (const [a, b] of [[square[0]!, square[2]!] as const, [square[1]!, square[3]!] as const])
      children.push({
        kind: 'line',
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        stroke,
        strokeWidth: 0.9,
        vectorEffect: 'non-scaling-stroke',
        pointerEvents: 'none',
      })
  }

  const levelData = ctx.levelData as ColumnFloorplanLevelData | undefined
  const gridReference = resolveStructuralGridReference(
    [centerX, centerZ],
    levelData?.structuralGrids ?? [],
  )
  if (gridReference) {
    children.push({
      kind: 'text',
      x: centerX,
      y: centerZ + halfZ + GRID_REFERENCE_OFFSET,
      text: gridReference,
      fontSize: GRID_REFERENCE_FONT_SIZE,
      fill: stroke,
      fontWeight: 700,
      textAnchor: 'middle',
      dominantBaseline: 'middle',
      upright: true,
      metadata: floorplanGeometryMetadata({ annotationRole: 'column-center' }),
    })
  }

  // Hatch overlay on selected — same `<defs>` pattern as the wall.
  if (isSelected && palette) {
    children.push({
      kind: 'hatch',
      points,
      color: palette.selectedHatch,
      opacity: 0.7,
    })
  }

  return { kind: 'group', children }
}

export function getColumnFloorplanFootprint(node: ColumnNode): FloorplanPoint[] {
  if (node.section)
    return profileRings(node.section)[0]!.map(([x, y]) => {
      const [u, v] = rotatePlanVector(x, -y, -node.rotation)
      return [node.position[0] + u, node.position[2] + v]
    })
  if (node.source) {
    const cos = Math.cos(node.rotation),
      sin = Math.sin(node.rotation)
    const { min, max } = node.source.manifest.bounds
    const footprint: [number, number][] = [
      [min[0], min[2]],
      [max[0], min[2]],
      [max[0], max[2]],
      [min[0], max[2]],
    ]
    return footprint.map(([x, z]) => [
      node.position[0] + x * cos + z * sin,
      node.position[2] - x * sin + z * cos,
    ])
  }
  return getColumnPlanFootprint(node).map((point) => [point.x, point.y])
}

// ── Inlined helpers from legacy floorplan-panel.tsx ───────────────────

type PlanPoint = { x: number; y: number }

function rotatePlanVector(x: number, y: number, rotation: number): [number, number] {
  const c = Math.cos(rotation)
  const s = Math.sin(rotation)
  return [x * c - y * s, x * s + y * c]
}

function getRotatedRectanglePolygon(
  center: PlanPoint,
  width: number,
  depth: number,
  rotation: number,
): PlanPoint[] {
  const halfW = width / 2
  const halfD = depth / 2
  const corners: Array<[number, number]> = [
    [-halfW, -halfD],
    [halfW, -halfD],
    [halfW, halfD],
    [-halfW, halfD],
  ]
  return corners.map(([x, y]) => {
    const [rx, ry] = rotatePlanVector(x, y, rotation)
    return { x: center.x + rx, y: center.y + ry }
  })
}

function getColumnPlanFootprint(column: ColumnNode): PlanPoint[] {
  const { halfX, halfZ } = columnFootprintHalf(column)
  if (
    column.supportStyle === 'vertical' &&
    column.style !== 'cluster' &&
    ROUND_CROSS_SECTIONS.has(column.crossSection) &&
    column.baseStyle === 'none' &&
    ['none', 'simple', 'simple-slab'].includes(column.capitalStyle) &&
    column.panelCount === 0 &&
    column.shaftDetail !== 'panelled'
  ) {
    const segments =
      column.crossSection === 'octagonal' ? 8 : column.crossSection === 'sixteen-sided' ? 16 : 32
    return Array.from({ length: segments }, (_, i) => {
      const angle = (i * Math.PI * 2) / segments
      const [x, z] = rotatePlanVector(
        Math.sin(angle) * halfX,
        Math.cos(angle) * halfZ,
        -column.rotation,
      )
      return { x: column.position[0] + x, y: column.position[2] + z }
    })
  }
  return getRotatedRectanglePolygon(
    { x: column.position[0], y: column.position[2] },
    halfX * 2,
    halfZ * 2,
    -column.rotation,
  )
}
