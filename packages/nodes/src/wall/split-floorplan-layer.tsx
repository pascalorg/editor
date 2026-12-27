'use client'

import {
  formatLinearMeasurement,
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallFaceOffsets,
  isNativeWall,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import {
  clientToPlan,
  FloorplanDraftMeasurement,
  type FloorplanToolContext,
  useFloorplanRender,
} from '@pascal-app/editor'
import { getSceneTheme, useViewer } from '@pascal-app/viewer'
import { useEffect, useRef } from 'react'
import { bindWallSplitPointer } from './split-pointer'
import { wallSplitDistance, wallSplitMarkerColor, wallSplitSegmentLabels } from './split-preview'
import { useWallSplit } from './split-store'

/** The plan side of the wall's `split` reshape (`reshapeLayers.split`): the same draft as 3D. */
export default function WallSplitFloorplanLayer(_props: FloorplanToolContext) {
  const draft = useWallSplit((s) => s.draft)
  const wall = useScene((s) => (draft ? s.nodes[draft.wallId] : undefined))
  const levelId = useViewer((s) => s.selection.levelId)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const isDark = useViewer((s) => getSceneTheme(s.sceneTheme).appearance === 'dark')
  const context = useFloorplanRender()
  const upp = context?.unitsPerPixel ?? 0.01
  const zoom = useRef(upp)
  zoom.current = upp
  // One binding for the whole session: a press that changes piece, or a zoom, keeps its release.
  const armed = isNativeWall(wall) && wall.parentId === levelId
  useEffect(() => {
    if (!armed) return
    const scene = document.querySelector<SVGGElement>('g[data-floorplan-scene]')
    const surface = scene?.ownerSVGElement
    if (!surface) return
    return bindWallSplitPointer(surface, (event) => {
      if (!(event.target instanceof Node && surface.contains(event.target))) return null
      const point = clientToPlan(event.clientX, event.clientY)
      if (!point) return null
      for (const piece of useWallSplit.getState().draft?.pieces ?? []) {
        const current = useScene.getState().nodes[piece.id]
        if (!isNativeWall(current)) continue
        const distance = wallSplitDistance(current, point)
        // Only the wall's own stroke is a target, including its endpoint exclusion zones.
        const frame = frameAt(current, distance)
        const off = Math.hypot(frame.point.x - point[0], frame.point.y - point[1])
        if (off <= hitHalfWidth(current, zoom.current)) return piece.from + distance
      }
      return null
    })
  }, [armed])
  if (!draft || !isNativeWall(wall) || wall.parentId !== levelId) return null
  const { preview, snap } = draft
  const half = hitHalfWidth(wall, upp)
  const color = wallSplitMarkerColor(preview.valid)
  const cut = preview.frames[0]?.point
  return (
    <g data-testid="pascal-split-marker-2d" pointerEvents="none">
      {snap?.kind === 'alignment' && cut && (
        <line
          stroke="#818cf8"
          strokeDasharray={`${4 * upp} ${3 * upp}`}
          strokeOpacity={0.8}
          strokeWidth={upp}
          x1={snap.anchor[0]}
          x2={cut.x}
          y1={snap.anchor[1]}
          y2={cut.y}
        />
      )}
      {preview.frames.map(({ point, normal }, index) => {
        const line = {
          x1: point.x - normal.x * half,
          y1: point.y - normal.y * half,
          x2: point.x + normal.x * half,
          y2: point.y + normal.y * half,
        }
        return (
          <g key={index}>
            <line {...line} stroke="#f7f3ed" strokeLinecap="round" strokeWidth={7 * upp} />
            <line {...line} stroke={color} strokeLinecap="round" strokeWidth={3 * upp} />
          </g>
        )
      })}
      {!preview.valid && cut ? (
        <text
          fill={color}
          fontSize={12 * upp}
          paintOrder="stroke"
          stroke={isDark ? '#0f172a' : '#ffffff'}
          strokeWidth={3 * upp}
          textAnchor="middle"
          x={cut.x}
          y={cut.y - half - 6 * upp}
        >
          {preview.message}
        </text>
      ) : (
        wallSplitSegmentLabels(wall, preview).map((segment, index) => (
          <FloorplanDraftMeasurement
            key={index}
            labelBackground={isDark ? '#0f172a' : '#ffffff'}
            labelText={isDark ? '#e2e8f0' : '#171717'}
            measurement={{
              lengthLabel: `${formatLinearMeasurement(segment.length, unit, metricNotation)}${segment.count > 1 ? ` × ${segment.count}` : ''}`,
              midpoint: segment.midpoint,
              direction: segment.direction,
              angleLabels: [],
            }}
            measurementStroke={context?.palette.measurementStroke ?? color}
            sceneRotationDeg={context?.sceneRotationDeg ?? 0}
            unitsPerPixel={upp}
          />
        ))
      )}
    </g>
  )
}

/** The wall's stroke plus a finger's width, so the cut can be grabbed at any zoom. */
function hitHalfWidth(wall: WallNode, upp: number) {
  return Math.max(getWallFaceOffsets(wall).a, -getWallFaceOffsets(wall).b) + 8 * upp
}

function frameAt(wall: WallNode, distance: number) {
  const length = getWallCurveLength(wall)
  return getWallCurveFrameAt(wall, length > 0 ? distance / length : 0)
}
