import {
  type AnyNode,
  type AnyNodeId,
  type FenceFeatureData,
  type FenceFeatureNode,
  type FenceGateLeaf,
  type FenceWithFeatures,
  type FloorplanGeometry,
  fenceFeatureData,
  fenceWithFeatures,
  type GeometryContext,
  getFenceCenterlineFrameAt,
  getFenceCenterlineLength,
  getFenceGateMotion,
} from '@pascal-app/core'
import { getFenceGateSlideClearance } from '../fence/geometry-parts'

export function buildFenceFeatureFloorplan(
  child: FenceFeatureNode,
  ctx: GeometryContext,
): FloorplanGeometry | null {
  // Resolved, not `ctx.parent`: a fence being dragged is where it is drawn, not where it is stored.
  const node = child.parentId ? ctx.resolve(child.parentId as AnyNodeId) : null
  if (node?.type !== 'fence') return null
  // Its sibling gates and openings bound where a sliding leaf may park.
  const siblings = (node.children ?? []).map((id) => ctx.resolve(id as AnyNodeId))
  return buildFenceFeatureSymbol(fenceFeatureData(child), fenceWithFeatures(node, siblings), ctx)
}

/** Its fence, and the gates and openings beside it: they bound where a sliding leaf may park. */
export function fenceFeatureFloorplanDependencies(
  node: FenceFeatureNode,
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
): AnyNodeId[] {
  if (!node.parentId) return []
  const fence = nodes[node.parentId as AnyNodeId]
  const siblings =
    fence?.type === 'fence' ? (fence.children as AnyNodeId[]).filter((id) => id !== node.id) : []
  return [node.parentId as AnyNodeId, ...siblings]
}

/** Points along a sliding leaf's path, from closed to fully open: where its middle passes. */
const SLIDE_TRACE_STEPS = 32

function leafMiddle(leaf: FenceGateLeaf) {
  return { x: (leaf.hinge.x + leaf.end.x) / 2, y: (leaf.hinge.y + leaf.end.y) / 2 }
}

export function buildFenceFeatureSymbol(
  data: FenceFeatureData,
  node: FenceWithFeatures,
  ctx: GeometryContext,
  interactive = true,
): FloorplanGeometry {
  const length = Math.max(getFenceCenterlineLength(node), 0.001)
  const feature = {
    ...data,
    startT: (data.center - data.width / 2) / length,
    endT: (data.center + data.width / 2) / length,
    centerT: data.center / length,
  }
  const features = [feature]
  const isSelected = interactive && (ctx.viewState?.selected ?? false)
  const accentStroke = isSelected
    ? (ctx.viewState?.palette?.selectedStroke ?? '#8381ed')
    : ctx.viewState?.hovered
      ? '#8381ed'
      : '#111827'
  const markerSurface = '#ffffff'
  const children: FloorplanGeometry[] = []
  for (const feature of features) {
    const start = getFenceCenterlineFrameAt(node, feature.startT).point
    const end = getFenceCenterlineFrameAt(node, feature.endT).point
    if (feature.showPosts !== false)
      for (const point of [start, end]) {
        children.push({
          kind: 'circle',
          cx: point.x,
          cy: point.y,
          r: Math.max(node.postSize / 2, 0.04),
          fill: markerSurface,
          stroke: accentStroke,
          strokeWidth: 1.5,
          vectorEffect: 'non-scaling-stroke',
        })
      }
    if (feature.kind === 'gate') {
      const motion = getFenceGateMotion(
        node,
        feature,
        feature.operation === 'slide' ? getFenceGateSlideClearance(node, data) : undefined,
      )
      const leaves = motion.at(feature.openAngle ?? 0)
      if (motion.sliding && (feature.openAngle ?? 0) > 0) {
        // A sliding leaf does not turn on its hinge: show where it closes and the path it runs.
        const traces = Array.from({ length: SLIDE_TRACE_STEPS + 1 }, (_, step) =>
          motion.at(((feature.openAngle ?? 0) * step) / SLIDE_TRACE_STEPS),
        )
        for (const [leafIndex, closed] of traces[0]!.entries()) {
          children.push({
            kind: 'line',
            x1: closed.hinge.x,
            y1: closed.hinge.y,
            x2: closed.end.x,
            y2: closed.end.y,
            stroke: accentStroke,
            strokeWidth: 1,
            strokeDasharray: '4 3',
            vectorEffect: 'non-scaling-stroke',
          })
          const path = traces.map((pose) => leafMiddle(pose[leafIndex]!))
          children.push({
            kind: 'path',
            d: path
              .map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${point.y}`)
              .join(' '),
            fill: 'none',
            stroke: accentStroke,
            strokeWidth: 1,
            strokeDasharray: '4 3',
            vectorEffect: 'non-scaling-stroke',
          })
        }
      }
      for (const leaf of leaves) {
        children.push({
          kind: 'line',
          x1: leaf.hinge.x,
          y1: leaf.hinge.y,
          x2: leaf.end.x,
          y2: leaf.end.y,
          stroke: accentStroke,
          strokeWidth: 3,
          vectorEffect: 'non-scaling-stroke',
        })
        children.push({
          kind: 'hit-line',
          x1: leaf.hinge.x,
          y1: leaf.hinge.y,
          x2: leaf.end.x,
          y2: leaf.end.y,
          strokeWidthPx: 16,
          cursor: 'pointer',
        })
        const angle = leaf.rotation - leaf.closedAngle
        if (!motion.sliding && Math.abs(angle) > 0.001) {
          const x = leaf.hinge.x + Math.cos(leaf.closedAngle) * leaf.width
          const y = leaf.hinge.y + Math.sin(leaf.closedAngle) * leaf.width
          children.push({
            kind: 'path',
            d: `M ${x} ${y} A ${leaf.width} ${leaf.width} 0 0 ${angle > 0 ? 1 : 0} ${leaf.end.x} ${leaf.end.y}`,
            fill: 'none',
            stroke: accentStroke,
            strokeWidth: 1,
            strokeDasharray: '4 3',
            vectorEffect: 'non-scaling-stroke',
          })
        }
      }
    }
  }

  if (data.kind === 'opening') {
    const a = getFenceCenterlineFrameAt(node, feature.startT).point
    const b = getFenceCenterlineFrameAt(node, feature.endT).point
    children.push({
      kind: 'line',
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      stroke: accentStroke,
      strokeWidth: 1.5,
      strokeDasharray: '4 3',
      vectorEffect: 'non-scaling-stroke',
    })
    children.push({
      kind: 'hit-line',
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      strokeWidthPx: 18,
      cursor: 'pointer',
    })
  }
  return { kind: 'group', children }
}
