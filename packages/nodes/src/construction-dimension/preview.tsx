'use client'

import { measurementAnchorFallback } from '@pascal-app/core'
import {
  FloorplanGeometryRenderer,
  type FloorplanToolContext,
  type PickFrame,
  useFloorplanRender,
} from '@pascal-app/editor'
import {
  buildConstructionDimensionPreviewGeometries,
  normalizeConstructionDimensionMode,
  resolveConstructionDimensionDraftDirection,
  type Stage,
} from './recipe'

export function DimensionPreview(props: PickFrame<Stage> & FloorplanToolContext) {
  const { draft, hover, unit, metricNotation, sceneApi, toolDefaults } = props
  const renderContext = useFloorplanRender()
  const anchors = draft?.anchors ?? []
  const points = anchors.map(measurementAnchorFallback)
  const baseline = draft?.state === 'baseline'
  const preview =
    baseline && hover
      ? buildConstructionDimensionPreviewGeometries(
          points,
          hover.point,
          unit,
          normalizeConstructionDimensionMode(toolDefaults?.mode),
          metricNotation,
          resolveConstructionDimensionDraftDirection(points, anchors, sceneApi.nodes()),
        )
      : []
  const witnessDraftPoints = !baseline && hover ? [...points, hover.point] : points
  const unitsPerPixel = renderContext?.unitsPerPixel ?? 0.01
  const r = 10 * unitsPerPixel
  const stroke = hover?.anchor ? '#22c55e' : '#06b6d4'
  const [x, , y] = hover?.point ?? [0, 0, 0]
  const line = { stroke, strokeWidth: 1.5, vectorEffect: 'non-scaling-stroke' } as const
  return (
    <g pointerEvents="none">
      {witnessDraftPoints.length >= 2 && (!baseline || preview.length === 0) ? (
        <polyline
          fill="none"
          points={witnessDraftPoints.map((point) => `${point[0]},${point[2]}`).join(' ')}
          stroke="#06b6d4"
          strokeDasharray="6 5"
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
        />
      ) : null}
      {preview.map((geometry, index) => (
        <FloorplanGeometryRenderer
          annotationUnitsPerPoint={unitsPerPixel}
          geometry={geometry}
          key={`${index}-${geometry.kind}`}
          sceneRotationDeg={renderContext?.sceneRotationDeg ?? 0}
        />
      ))}
      {points.map((point, index) => (
        <circle
          fill="#06b6d4"
          key={`${index}-${point.join('-')}`}
          r={4.5 * unitsPerPixel}
          stroke="#ffffff"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
          cx={point[0]}
          cy={point[2]}
        />
      ))}
      {hover && (
        <g>
          <circle {...line} cx={x} cy={y} fill="none" r={r} strokeWidth={2} />
          <line {...line} x1={x - r * 1.4} x2={x + r * 1.4} y1={y} y2={y} />
          <line {...line} x1={x} x2={x} y1={y - r * 1.4} y2={y + r * 1.4} />
        </g>
      )}
    </g>
  )
}
