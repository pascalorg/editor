'use client'

import { memo } from 'react'

/**
 * The weight of a draft outline drawn as a full line (screen pixels): the one the plan gives
 * the slab and ceiling drafts. The default is a hairline, for drafts read by their fill.
 */
export const FLOORPLAN_DRAFT_OUTLINE_WIDTH = '1'

type SvgLine = {
  x1: number
  y1: number
  x2: number
  y2: number
}

type FloorplanDraftLayerProps = {
  draftPolygonPoints: string | null
  /** A draft with no fill to read it by: its weight and dashes are screen pixels. */
  linearDraftSegment: SvgLine | null
  polygonDraftPolygonPoints: string | null
  polygonDraftPolylinePoints: string | null
  polygonDraftClosingSegment: SvgLine | null
  draftAnchorPoints: Array<{ x: number; y: number; isPrimary: boolean }>
  draftFill: string
  draftStroke: string
  polygonDraftStroke?: string
  polygonDraftStrokeWidth?: string
  anchorFill: string
  unitsPerPixel: number
}

export const FloorplanDraftLayer = memo(function FloorplanDraftLayer({
  draftPolygonPoints,
  linearDraftSegment,
  polygonDraftPolygonPoints,
  polygonDraftPolylinePoints,
  polygonDraftClosingSegment,
  draftAnchorPoints,
  draftFill,
  draftStroke,
  polygonDraftStroke,
  polygonDraftStrokeWidth = '0.08',
  anchorFill,
  unitsPerPixel,
}: FloorplanDraftLayerProps) {
  const primaryAnchorRadius = 6 * unitsPerPixel
  const secondaryAnchorRadius = 5 * unitsPerPixel
  const activePolygonDraftStroke = polygonDraftStroke ?? draftStroke

  return (
    <>
      {draftPolygonPoints && (
        <polygon
          fill={draftFill}
          fillOpacity={0.35}
          points={draftPolygonPoints}
          stroke={draftStroke}
          strokeDasharray="0.24 0.12"
          strokeWidth="0.07"
          vectorEffect="non-scaling-stroke"
        />
      )}

      {linearDraftSegment && (
        <line
          stroke={draftStroke}
          strokeDasharray="6 4"
          strokeLinecap="round"
          strokeOpacity={0.95}
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
          x1={linearDraftSegment.x1}
          x2={linearDraftSegment.x2}
          y1={linearDraftSegment.y1}
          y2={linearDraftSegment.y2}
        />
      )}

      {polygonDraftPolygonPoints && (
        <polygon
          fill={draftFill}
          fillOpacity={0.2}
          points={polygonDraftPolygonPoints}
          stroke="none"
        />
      )}

      {polygonDraftPolylinePoints && (
        <polyline
          fill="none"
          points={polygonDraftPolylinePoints}
          stroke={activePolygonDraftStroke}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={polygonDraftStrokeWidth}
          vectorEffect="non-scaling-stroke"
        />
      )}

      {polygonDraftClosingSegment && (
        <line
          stroke={activePolygonDraftStroke}
          strokeDasharray="0.16 0.1"
          strokeLinecap="round"
          strokeOpacity={0.75}
          strokeWidth={polygonDraftStrokeWidth}
          vectorEffect="non-scaling-stroke"
          x1={polygonDraftClosingSegment.x1}
          x2={polygonDraftClosingSegment.x2}
          y1={polygonDraftClosingSegment.y1}
          y2={polygonDraftClosingSegment.y2}
        />
      )}

      {draftAnchorPoints.map((point, index) => (
        <circle
          cx={point.x}
          cy={point.y}
          fill={point.isPrimary ? anchorFill : draftStroke}
          fillOpacity={0.95}
          key={`polygon-draft-${index}`}
          pointerEvents="none"
          r={point.isPrimary ? primaryAnchorRadius : secondaryAnchorRadius}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </>
  )
})
