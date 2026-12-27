import {
  type AnyNode,
  calculateLevelLayerMiters,
  calculateWallMiters,
  type FloorplanGeometry,
  type FloorplanPoint,
  type FloorplanWallDimensionFaces,
  floorplanGeometryMetadata,
  type GeometryContext,
  getWallBodyCenterOffset,
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallEffectiveHeightForNodes,
  getWallFaceOffsets,
  getWallLayerPolylines,
  getWallMidpointHandlePoint,
  getWallPlanFootprint,
  getWallThickness,
  isCurvedWall,
  isNativeWall,
  isRailingWall,
  readFloorplanContext,
  WALL_PUSH_AFFORDANCE,
  type WallLayerMiterData,
  type WallLayerPolyline,
  type WallMiterData,
  type WallNode,
  type WallPushArrowPayload,
  wallBelowPlanCut,
  wallLayerBoundaryOffsets,
} from '@pascal-app/core'
import { constructionDimensionStandard } from '../shared/construction-dimension-standards'
import {
  buildCurvedWallConstructionDimensions,
  buildLevelWallConstructionDimensionPlan,
  buildWallConstructionDimensions,
  constructionDimensionFace,
  renderPlannedConstructionDimensions,
  type WallConstructionDimensionPlan,
} from './construction-dimensions'
import { buildCurtainWallFloorplan } from './curtain-wall-floorplan'
import { buildRailingWallFloorplan } from './railing-wall-floorplan'

// Same constants the legacy `getFloorplanWall` uses (editor/lib/floorplan/walls.ts).
// Slightly exaggerates thin walls so the 2D plan stays legible without
// drifting from BIM data. Inlined to keep nodes/wall self-contained.
const FLOORPLAN_WALL_THICKNESS_SCALE = 1.18
const FLOORPLAN_MIN_VISIBLE_WALL_THICKNESS = 0.13
const FLOORPLAN_MAX_EXTRA_THICKNESS = 0.035
const FLOORPLAN_SELECTION_HATCH_SPACING = 0.12
const FLOORPLAN_SELECTED_WALL_STROKE_WIDTH = 0.03
const FLOORPLAN_RAILING_STROKE_WIDTH = 0.01
const FLOORPLAN_SELECTION_HATCH_STROKE_WIDTH = 0.02
// The automatic strings measure finished faces; a partition meeting a facade
// is dimensioned to both of its faces.
const FINISHED_FACE_DIMENSIONS = {
  datumPolicy: 'wall-face',
  intersectionReferencePolicy: 'both-faces',
} as const

function floorplanWallThickness(wall: WallNode): number {
  const baseThickness = getWallThickness(wall)
  // A railing draws as thin as its posts.
  if (isRailingWall(wall)) return baseThickness
  const scaledThickness = baseThickness * FLOORPLAN_WALL_THICKNESS_SCALE
  return Math.min(
    baseThickness + FLOORPLAN_MAX_EXTRA_THICKNESS,
    Math.max(baseThickness, scaledThickness, FLOORPLAN_MIN_VISIBLE_WALL_THICKNESS),
  )
}

function exaggerateWallThickness(wall: WallNode): WallNode {
  return { ...wall, thickness: floorplanWallThickness(wall) }
}

// Assembly offsets are measured from the body centre; a justified wall's body
// sits off its reference line, so the layer lines move with it.
function wallLayerOffsets(wall: WallNode): number[] {
  const centre = getWallBodyCenterOffset(wall)
  return wallLayerBoundaryOffsets(wall, getWallThickness(wall)).map((offset) => offset + centre)
}

export type WallFloorplanLevelData = {
  miters: WallMiterData
  documentMiters: WallMiterData
  layerMiters: WallLayerMiterData
  documentLayerMiters: WallLayerMiterData
  /** Built on first read: a level whose plan shows no automatic dimensions never pays for it. */
  readonly constructionDimensions: WallConstructionDimensionPlan
}

// --- Assembly layer lines ---------------------------------------------------
//
// The mitered outer footprint is unchanged; these are the boundaries BETWEEN
// the assembly's layers, offset in from the footprint and mitered at the same
// corners so they meet cleanly (see `calculateLevelLayerMiters` in
// `packages/core/src/systems/wall/wall-assembly.ts` for the corner, T-junction
// and different-assembly rules).
//
// In `document` purpose the framing cavity gets the standard poché (a light
// hatch) and the finish layers are thin solid lines. In `edit` purpose the
// footprint keeps today's look and the layer lines are drawn at reduced
// opacity with no poché, so the editor stays readable.
//
// Curved walls are skipped: the offset miter is a straight-line construction
// and a curved wall's layers would need arc offsets. Stated plainly rather
// than approximated — a curved wall draws exactly as it does today.
const LAYER_LINE_STROKE = '#1f2937'
const LAYER_LINE_WIDTH_DOCUMENT = 0.008
const LAYER_LINE_WIDTH_EDIT = 0.006
const LAYER_LINE_OPACITY_EDIT = 0.35
const FRAMING_POCHE_COLOR = '#94a3b8'
const FRAMING_POCHE_OPACITY = 0.28

/** Along-wall spans, measured from `wall.start`, occupied by doors / windows. */
function openingSpans(wall: WallNode, children: AnyNode[]): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (const child of children) {
    if (child.type !== 'door' && child.type !== 'window') continue
    const distance = child.position?.[0]
    const width = (child as { width?: number }).width
    if (typeof distance !== 'number' || typeof width !== 'number' || width <= 0) continue
    spans.push([distance - width / 2, distance + width / 2])
  }
  return spans.sort((a, b) => a[0] - b[0])
}

/**
 * Cut one mitered layer boundary at the openings hosted by the wall, so an
 * opening reads as a hole through EVERY layer and not just the footprint.
 * Parameterised along the wall direction, which is exact for straight walls.
 */
function cutAtOpenings(
  line: WallLayerPolyline,
  wall: WallNode,
  spans: Array<[number, number]>,
): Array<{ start: FloorplanPoint; end: FloorplanPoint }> {
  const segment = {
    start: [line.start.x, line.start.y] as FloorplanPoint,
    end: [line.end.x, line.end.y] as FloorplanPoint,
  }
  if (spans.length === 0) return [segment]

  const dx = wall.end[0] - wall.start[0]
  const dy = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dy)
  if (length < 1e-9) return [segment]
  const ux = dx / length
  const uy = dy / length
  const along = (p: { x: number; y: number }) =>
    (p.x - wall.start[0]) * ux + (p.y - wall.start[1]) * uy
  const a0 = along(line.start)
  const a1 = along(line.end)
  if (Math.abs(a1 - a0) < 1e-9) return [segment]

  const at = (t: number): FloorplanPoint => [
    line.start.x + (line.end.x - line.start.x) * t,
    line.start.y + (line.end.y - line.start.y) * t,
  ]
  const toT = (distance: number) => (distance - a0) / (a1 - a0)

  const pieces: Array<{ start: FloorplanPoint; end: FloorplanPoint }> = []
  let cursor = 0
  for (const [lo, hi] of spans) {
    const tLo = Math.max(0, Math.min(1, toT(lo)))
    const tHi = Math.max(0, Math.min(1, toT(hi)))
    const from = Math.min(tLo, tHi)
    const to = Math.max(tLo, tHi)
    if (from > cursor + 1e-6) pieces.push({ start: at(cursor), end: at(from) })
    cursor = Math.max(cursor, to)
  }
  if (cursor < 1 - 1e-6) pieces.push({ start: at(cursor), end: at(1) })
  return pieces
}

/**
 * The layer-boundary lines plus the framing poché for one wall.
 * `wall` is the (possibly exaggerated) wall the footprint was built from, so
 * the stack is scaled to whatever thickness is actually drawn.
 */
function buildWallAssemblyLayers(
  wall: WallNode,
  source: WallNode,
  layerMiters: WallLayerMiterData,
  children: AnyNode[],
  documentMode: boolean,
): FloorplanGeometry[] {
  if (!source.assembly || isCurvedWall(source)) return []
  const offsets = wallLayerOffsets(wall)
  if (offsets.length < 3) return []
  const lines = getWallLayerPolylines(wall, layerMiters, offsets)
  if (lines.length < 3) return []

  const spans = openingSpans(source, children)
  const out: FloorplanGeometry[] = []

  // Framing poché first, so the boundary lines sit on top of it.
  if (documentMode) {
    for (let i = 0; i < lines.length - 1; i += 1) {
      if (lines[i + 1]!.role !== 'framing') continue
      const outer = lines[i]!
      const inner = lines[i + 1]!
      out.push({
        kind: 'hatch',
        points: [
          [outer.start.x, outer.start.y],
          [outer.end.x, outer.end.y],
          [inner.end.x, inner.end.y],
          [inner.start.x, inner.start.y],
        ],
        color: FRAMING_POCHE_COLOR,
        opacity: FRAMING_POCHE_OPACITY,
      })
    }
  }

  // Interior boundaries only — index 0 and the last index are the two outer
  // faces, already drawn by the mitered footprint polygon.
  for (let i = 1; i < lines.length - 1; i += 1) {
    for (const piece of cutAtOpenings(lines[i]!, source, spans)) {
      out.push({
        kind: 'line',
        x1: piece.start[0],
        y1: piece.start[1],
        x2: piece.end[0],
        y2: piece.end[1],
        stroke: LAYER_LINE_STROKE,
        strokeWidth: documentMode ? LAYER_LINE_WIDTH_DOCUMENT : LAYER_LINE_WIDTH_EDIT,
        opacity: documentMode ? 1 : LAYER_LINE_OPACITY_EDIT,
        pointerEvents: 'none',
        metadata: floorplanGeometryMetadata({ renderPass: 'overlay' }),
      })
    }
  }

  return out
}

export function computeWallFloorplanLevelData({
  siblings,
  nodes,
  levelId,
}: {
  levelId?: string
  siblings: ReadonlyArray<WallNode>
  nodes: Record<string, AnyNode>
}): WallFloorplanLevelData {
  const level = levelId && nodes[levelId]
  const order = new Map(
    level && 'children' in level ? level.children?.map((id, i) => [id as string, i]) : [],
  )
  const documentWalls = siblings
    .filter(isNativeWall)
    .sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
  const walls = documentWalls.map(exaggerateWallThickness)
  const miters = calculateWallMiters(walls)
  const documentMiters = calculateWallMiters(documentWalls)
  let constructionDimensions: WallConstructionDimensionPlan | undefined
  return {
    miters,
    documentMiters,
    layerMiters: calculateLevelLayerMiters(walls, miters, wallLayerOffsets),
    documentLayerMiters: calculateLevelLayerMiters(documentWalls, documentMiters, wallLayerOffsets),
    get constructionDimensions() {
      constructionDimensions ??= buildLevelWallConstructionDimensionPlan(
        siblings,
        nodes,
        constructionDimensionStandard(FINISHED_FACE_DIMENSIONS),
        levelId,
      )
      return constructionDimensions
    },
  }
}

/**
 * Stage C floor-plan builder for wall — emits the full chrome stack the
 * legacy `floorplan-panel.tsx` rendered inline:
 *
 *   1. The mitered footprint polygon (themed fill + stroke).
 *   2. A diagonal hatch overlay when selected.
 *   3. A transparent hit-line on the centerline so the user can grab the
 *      wall body easily.
 *   4. Two endpoint handles (start + end) when selected — the registry
 *      layer hosts the 5-circle stack + hover transitions + 2D drag .
 *   5. Exterior facade strings plus interior wall spans and hosted-opening widths.
 *
 * `ctx.levelData` provides the shared level miter graph when the floor-plan
 * dispatcher precomputes it; `ctx.siblings` remains the fallback path for
 * direct builder callers.
 */
export function buildWallFloorplan(node: WallNode, ctx: GeometryContext): FloorplanGeometry | null {
  const { automaticDimensions, metricNotation, purpose, wallDimensionFaces } =
    readFloorplanContext(ctx)
  const documentMode = purpose === 'document'
  const wallForPurpose = (wall: WallNode) => (documentMode ? wall : exaggerateWallThickness(wall))
  const self = wallForPurpose(node)
  // Prefer the level-batch miter graph the floor-plan dispatcher precomputes
  // once per pass (`computeWallFloorplanLevelData`). Only the fallback path —
  // a direct builder caller with no shared data — pays the O(N) exaggerate +
  // level-wide miter calc per wall; the dispatcher path is O(1) here, which is
  // what keeps a wall drag from being O(N²) across the level.
  const levelData = ctx.levelData as WallFloorplanLevelData | undefined
  let purposeWalls: WallNode[] | undefined
  const getPurposeWalls = () => {
    purposeWalls ??= [
      self,
      ...ctx.siblings.filter((s): s is AnyNode & WallNode => isNativeWall(s)).map(wallForPurpose),
    ]
    return purposeWalls
  }
  const miters =
    (documentMode ? levelData?.documentMiters : levelData?.miters) ??
    calculateWallMiters(getPurposeWalls())
  const getLayerMiters = () =>
    (documentMode ? levelData?.documentLayerMiters : levelData?.layerMiters) ??
    calculateLevelLayerMiters(getPurposeWalls(), miters, wallLayerOffsets)

  const polygon = getWallPlanFootprint(self, miters)
  if (!polygon || polygon.length < 3) return null

  const view = ctx.viewState
  const palette = view?.palette
  const isSelected = view?.selected ?? false
  const isHighlighted = view?.highlighted ?? false
  const isHovered = view?.hovered ?? false
  const showSelectedChrome = isSelected || isHighlighted

  const points = polygon.map((p) => [p.x, p.y] as FloorplanPoint)

  // Stroke colour shifts: selected → theme accent; hover (when not
  // selected) → palette.wallHoverStroke (light blue from the legacy);
  // otherwise the dark grey carries through. Mirrors the legacy
  // `wallStroke` ternary in floorplan-panel.tsx around line 4356.
  const stroke =
    showSelectedChrome && palette
      ? palette.selectedStroke
      : isHovered && palette
        ? palette.wallHoverStroke
        : '#1f2937'
  // A railing is an outline round its posts, with no poché.
  const railing = isRailingWall(node)
  const fill =
    node.wallType === 'curtain' || railing
      ? 'transparent'
      : showSelectedChrome
        ? '#ffffff'
        : '#374151'

  const children: FloorplanGeometry[] = [
    {
      kind: 'polygon',
      points,
      fill,
      stroke,
      strokeWidth: showSelectedChrome
        ? FLOORPLAN_SELECTED_WALL_STROKE_WIDTH
        : railing
          ? FLOORPLAN_RAILING_STROKE_WIDTH
          : 0.02,
      opacity: 0.92,
      metadata: floorplanGeometryMetadata({ annotationObstacle: 'outline' }),
      // Once the wall is selected, the body keeps catching the pointer
      // so the cursor stays neutral (no drag/pointer affordance from
      // the slab below leaking through), but only the side-arrows and
      // endpoint handles should start a drag — the wrapper g's click
      // handler is a no-op re-select for the already-selected wall.
      cursor: isSelected ? 'default' : undefined,
    },
  ]

  if (node.wallType === 'curtain') {
    children.push(
      ...buildCurtainWallFloorplan(
        node,
        getWallEffectiveHeightForNodes(node, ctx.sceneNodes ?? {}, 0),
        stroke,
        ctx.children,
      ),
    )
  } else if (railing) {
    children.push(
      ...buildRailingWallFloorplan(
        node,
        ctx.children,
        ctx.siblings.filter((sibling): sibling is AnyNode & WallNode => isNativeWall(sibling)),
        stroke,
      ),
    )
  } else if (node.assembly) {
    // Assembly layer lines + framing poché, drawn inside the footprint.
    children.push(
      ...buildWallAssemblyLayers(self, node, getLayerMiters(), ctx.children, documentMode),
    )
  }

  if (automaticDimensions) {
    const dimensionStroke =
      isSelected && palette ? palette.selectedStroke : (palette?.measurementStroke ?? '#334155')
    const dimensionStandard = constructionDimensionStandard({
      ...FINISHED_FACE_DIMENSIONS,
      metricNotation,
    })
    const exteriorCornerDimensionStandard = constructionDimensionStandard({
      datumPolicy: 'structural-face',
      metricNotation,
    })
    if (isCurvedWall(node)) {
      children.push(
        ...buildCurvedWallConstructionDimensions(self, {
          unit: view?.unit ?? 'metric',
          stroke: dimensionStroke,
          profile: documentMode ? 'document' : 'editor',
          standard: exteriorCornerDimensionStandard,
          siblings: ctx.siblings.filter((sibling): sibling is AnyNode & WallNode =>
            isNativeWall(sibling),
          ),
        }),
      )
    } else {
      const planned = levelData?.constructionDimensions.get(node.id)
      if (planned) {
        children.push(
          ...renderPlannedConstructionDimensions(
            planned.filter((entry) =>
              measuresFace(wallDimensionFaces, constructionDimensionFace(entry.tier)),
            ),
            view?.unit ?? 'metric',
            dimensionStroke,
            documentMode ? 'document' : 'editor',
            dimensionStandard,
          ),
        )
      } else if (!levelData && measuresFace(wallDimensionFaces, 'exterior')) {
        // Without the level plan, only the exterior strings are drawn.
        children.push(
          ...buildWallConstructionDimensions(self, ctx, {
            unit: view?.unit ?? 'metric',
            stroke: dimensionStroke,
            profile: documentMode ? 'document' : 'editor',
            standard: exteriorCornerDimensionStandard,
          }),
        )
      }
    }
  }

  // Selection hatch overlay — only when the wall is *the* selected item
  // (not when it's just marquee-highlighted), matching the legacy.
  if (isSelected && palette) {
    children.push(...buildSelectedWallHatchLines(self, palette.selectedHatch))
  }

  // Hit-line on the centerline. Stroke width is in screen pixels so it
  // stays clickable at any zoom. Skipped while selected — the user has
  // the side-arrows / endpoint handles by then, and leaving the hit-line
  // live would re-introduce a "click-and-drag the wall body" path.
  if (!isSelected) {
    children.push({
      kind: 'hit-line',
      x1: node.start[0],
      y1: node.start[1],
      x2: node.end[0],
      y2: node.end[1],
      strokeWidthPx: 18,
      cursor: 'pointer',
    })
  }

  // Its ends, bend and thickness are `handles`, drawn by the plan's handle layer.
  if (isSelected) {
    // Side push arrows — two directional arrows at the wall midpoint,
    // pointing outward perpendicular to the wall. They are the 3D side
    // arrows' push (same handle, drag and commit, run by the floor plan for
    // `WALL_PUSH_AFFORDANCE`); only their placement is plan-specific.
    {
      const dx = node.end[0] - node.start[0]
      const dz = node.end[1] - node.start[1]
      const wallLength = Math.hypot(dx, dz)
      if (wallLength > 1e-6) {
        const midpoint = getWallMidpointHandlePoint(node)
        const nx = -dz / wallLength
        const nz = dx / wallLength
        const offsets = getWallFaceOffsets({ ...node, thickness: floorplanWallThickness(node) })
        const offset = offsets.a + 0.05
        const backOffset = -offsets.b + 0.05
        children.push({
          kind: 'move-arrow',
          point: [midpoint.x + nx * offset, midpoint.y + nz * offset],
          angle: Math.atan2(nz, nx),
          affordance: WALL_PUSH_AFFORDANCE,
          payload: { wallId: node.id, side: 'a' } satisfies WallPushArrowPayload,
        })
        children.push({
          kind: 'move-arrow',
          point: [midpoint.x - nx * backOffset, midpoint.y - nz * backOffset],
          angle: Math.atan2(-nz, -nx),
          affordance: WALL_PUSH_AFFORDANCE,
          payload: { wallId: node.id, side: 'b' } satisfies WallPushArrowPayload,
        })
      }
    }
  }

  const dim = (geometry: FloorplanGeometry): FloorplanGeometry => {
    if (geometry.kind === 'group') return { ...geometry, children: geometry.children.map(dim) }
    const faded = {
      ...geometry,
      opacity: ('opacity' in geometry ? (geometry.opacity ?? 1) : 1) * 0.35,
    }
    return faded
  }
  return { kind: 'group', children: wallBelowPlanCut(node, ctx) ? children.map(dim) : children }
}

function buildSelectedWallHatchLines(wall: WallNode, stroke: string): FloorplanGeometry[] {
  const length = getWallCurveLength(wall)
  if (length <= 1e-6) return []

  const offsets = getWallFaceOffsets(wall)
  const halfAlong = offsets.a - getWallBodyCenterOffset(wall)
  const count = Math.max(1, Math.floor(length / FLOORPLAN_SELECTION_HATCH_SPACING))
  const spacing = length / count
  const lines: FloorplanGeometry[] = []

  for (let index = 0; index < count; index += 1) {
    const along = (index + 0.5) * spacing
    const frame = getWallCurveFrameAt(wall, along / length)
    lines.push({
      kind: 'line',
      x1: frame.point.x - frame.tangent.x * halfAlong - frame.normal.x * -offsets.b,
      y1: frame.point.y - frame.tangent.y * halfAlong - frame.normal.y * -offsets.b,
      x2: frame.point.x + frame.tangent.x * halfAlong + frame.normal.x * offsets.a,
      y2: frame.point.y + frame.tangent.y * halfAlong + frame.normal.y * offsets.a,
      stroke,
      strokeWidth: FLOORPLAN_SELECTION_HATCH_STROKE_WIDTH,
      pointerEvents: 'none',
      metadata: floorplanGeometryMetadata({ renderPass: 'overlay' }),
    })
  }

  return lines
}

function measuresFace(
  faces: FloorplanWallDimensionFaces,
  face: Exclude<FloorplanWallDimensionFaces, 'both'>,
): boolean {
  return faces === 'both' || faces === face
}
