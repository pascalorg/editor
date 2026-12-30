import {
  type AnyNode,
  type AnyNodeId,
  ConstructionDimensionChainMode,
  ConstructionDimensionMode,
  ConstructionDimensionNode,
  constructionDimensionRequiredAnchorCount,
  type FloorplanGeometry,
  formatLinearMeasurement,
  getWallArcData,
  getWallCurveFrameAt,
  isNativeWall,
  type MeasurementAnchor,
  type MeasurementPoint,
  measurementAnchorFallback,
  type WallNode,
} from '@pascal-app/core'
import type { PickRecipe } from '@pascal-app/editor'
import { resolveMeasurementAnchor } from '../measurement/resolve'
import {
  arcGeometry,
  arcPoint,
  dimensionGroup,
  formatDegrees,
  labelGeometry,
  styledLine,
} from './floorplan'
import {
  alignConstructionDimensionDirectionToSharedWall,
  resolveCircularConstructionDimensionLayout,
  resolveConstructionDimensionLayout,
} from './geometry'

const MIN_DIMENSION_LENGTH = 0.001
export type Stage = 'witnesses' | 'baseline'
export const normalizeConstructionDimensionMode = (value: unknown) =>
  ConstructionDimensionMode.safeParse(value).data ?? 'linear'
export const normalizeConstructionDimensionChainMode = (value: unknown) =>
  ConstructionDimensionChainMode.safeParse(value).data ?? 'point-to-point'
export const dimensionOptions = (options: Record<string, unknown>) => ({
  mode: normalizeConstructionDimensionMode(options.mode),
  chainMode: normalizeConstructionDimensionChainMode(options.chainMode),
  drawingType: options.drawingType ?? 'floor-plan',
})
export const constructionDimensionUsesBaseline = (mode: ConstructionDimensionMode) =>
  ['linear', 'chord', 'arc-length', 'angular'].includes(mode)

export function buildCurvedWallConstructionDimensionDraft(
  wall: WallNode,
  mode: ConstructionDimensionMode,
) {
  const arc = getWallArcData(wall)
  if (!arc || (mode !== 'center-mark' && mode !== 'chord')) return null
  const feature = (featureId: string, x: number, z: number): MeasurementAnchor => ({
    kind: 'feature',
    reference: { nodeId: wall.id, featureId },
    fallback: [x, 0, z],
  })
  const mid = getWallCurveFrameAt(wall, 0.5).point
  const anchors =
    mode === 'chord'
      ? [feature('wall:start', ...wall.start), feature('wall:end', ...wall.end)]
      : [
          feature('wall:curve:center', arc.center.x, arc.center.y),
          feature('wall:midpoint', mid.x, mid.y),
        ]
  return { anchors }
}

export function resolveConstructionDimensionDraftDirection(
  points: readonly MeasurementPoint[],
  anchors?: readonly MeasurementAnchor[],
  nodes?: Readonly<Record<AnyNodeId, AnyNode>>,
): [number, number] | null {
  if (points.length < 2) return null
  const dx = points[1]![0] - points[0]![0]
  const dz = points[1]![2] - points[0]![2]
  const magnitude = Math.hypot(dx, dz)
  if (magnitude <= MIN_DIMENSION_LENGTH) return null
  const measuredDirection: [number, number] = [dx / magnitude, dz / magnitude]
  return anchors && nodes
    ? alignConstructionDimensionDirectionToSharedWall(measuredDirection, anchors, (id) => nodes[id])
    : measuredDirection
}

export const dimensionRecipe: PickRecipe<Stage> = (input) => {
  const { action, draft, hover, nodes, parentId, options, id } = input
  let anchors = draft?.anchors ?? []
  const baseline = draft?.state === 'baseline'
  const keep = (offset = false, snap = false): ReturnType<PickRecipe<Stage>> => ({
    accepted: true,
    next: { need: 'plan', state: offset ? 'baseline' : 'witnesses', anchors },
    sounds: snap ? ['sfx:grid-snap'] : [],
  })
  if (action === 'replan') {
    anchors = anchors.map((anchor) => {
      if (Array.isArray(anchor)) return anchor
      const { point, dangling } = resolveMeasurementAnchor(anchor, (id) => nodes[id], nodes)
      return dangling ? point : { ...anchor, fallback: point }
    })
    return keep(baseline)
  }
  const refuse = { accepted: false } as const
  if (action === 'escape' && baseline) return keep()
  if (action === 'escape' || action === 'back') {
    if (!anchors.length)
      return action === 'escape' ? { accepted: true, next: null, leave: true } : refuse
    anchors = anchors.slice(0, -1)
    return keep()
  }
  const { mode, chainMode, drawingType } = dimensionOptions(options)
  const continuous = mode === 'linear' && chainMode === 'continuous'
  const many = continuous || mode === 'coordinate'
  const required = constructionDimensionRequiredAnchorCount(mode)
  const witness = action === 'click' && !baseline
  if (action === 'finish' && (!many || baseline || anchors.length < required)) return refuse
  if (witness && hover) {
    const target = nodes[hover.targetNodeId as AnyNodeId]
    const curve =
      !anchors.length &&
      isNativeWall(target) &&
      buildCurvedWallConstructionDimensionDraft(target, mode)
    if (curve) anchors = curve.anchors
    else {
      // Escape reopens a full fixed sequence. Check the replacement against its retained prefix.
      if (!many) anchors = anchors.slice(0, required - 1)
      const last = anchors.at(-1)
      if (
        last &&
        !resolveConstructionDimensionDraftDirection([measurementAnchorFallback(last), hover.point])
      )
        return refuse
      anchors = [...anchors, hover.anchor ?? hover.point]
    }
    if (many || anchors.length < required) return keep(false, true)
  }
  if (!baseline && constructionDimensionUsesBaseline(mode)) return keep(true, true)
  const points = anchors.map(measurementAnchorFallback)
  const direction = resolveConstructionDimensionDraftDirection(points, anchors, nodes)
  const origin = baseline ? hover?.point : points.at(-1)
  if (!direction || !origin) return refuse
  const node = ConstructionDimensionNode.parse({
    id: id(),
    parentId,
    mode,
    chainMode,
    anchors,
    drawingType,
    name: continuous ? 'Continuous Dimension' : `${mode.replaceAll('-', ' ')} Dimension`,
    baseline: { origin: [origin[0], origin[2]], direction },
  })
  return {
    accepted: true,
    edit: { node, selection: [node.id] },
    next: null,
    leave: true,
    sounds: witness ? ['sfx:grid-snap', 'sfx:structure-build'] : ['sfx:structure-build'],
  }
}

export function buildConstructionDimensionPreviewGeometries(
  points: readonly MeasurementPoint[],
  [x, , y]: MeasurementPoint,
  unit: 'metric' | 'imperial',
  mode: ConstructionDimensionMode = 'linear',
  notation: 'meters' | 'millimeters' = 'meters',
  direction = resolveConstructionDimensionDraftDirection(points),
): FloorplanGeometry[] {
  const stroke = '#06b6d4'
  const format = (value: number) => formatLinearMeasurement(value, unit, notation)
  const angular = mode === 'angular'
  if (angular || mode === 'arc-length') {
    const layout = resolveCircularConstructionDimensionLayout(mode, points)
    if (!layout?.end || Math.abs(layout.sweep) <= 1e-6) return []
    const { center, startAngle, endAngle, sweep, radius, end, start } = layout
    const label = [x, y] as const
    const other = Math.hypot(end[0] - center[0], end[1] - center[1])
    const requested = Math.hypot(x - center[0], y - center[1])
    const r = angular ? Math.max(0.25, Math.min(Math.min(radius, other) * 0.9, requested)) : radius
    const mid = arcPoint(center, r, startAngle + sweep / 2)
    const path = arcGeometry(center, r, startAngle, sweep, stroke)
    const from = angular ? arcPoint(center, Math.max(radius, r + 0.12), startAngle) : start
    const to = arcPoint(center, angular ? Math.max(other, r + 0.12) : r, endAngle)
    const rays = [from, to].map((p) => styledLine(center, p, stroke, angular ? undefined : '6 5'))
    const marks = angular ? [...rays, path] : [path, ...rays]
    marks.push(styledLine(mid, label, stroke, '6 5'))
    const text = angular
      ? `∠ ${formatDegrees((Math.abs(sweep) * 180) / Math.PI)}`
      : `ARC ${format(layout.arcLength)}`
    return [
      dimensionGroup([
        ...marks.map((mark) => ({ ...mark, strokeWidth: 2, pointerEvents: 'none' as const })),
        labelGeometry(label, text, 0, true),
      ]),
    ]
  }
  if (!direction || !['linear', 'chord', 'radius', 'diameter'].includes(mode)) return []
  const { normal, segments } = resolveConstructionDimensionLayout(
    { chainMode: 'continuous', baseline: { origin: [x, y], direction } },
    points,
  )
  const prefix =
    mode === 'radius' ? 'R ' : mode === 'diameter' ? 'Ø ' : mode === 'chord' ? 'CH ' : ''
  return segments.map(
    ({ dimensionStart, dimensionEnd, value, witnessStart: start, witnessEnd: end }) => ({
      kind: 'dimension',
      start,
      end,
      dimensionStart,
      dimensionEnd,
      offsetNormal: normal,
      offsetDistance: 0,
      extensionOvershoot: 0.12,
      stroke,
      text: prefix + format(mode === 'radius' ? value / 2 : value),
    }),
  )
}
