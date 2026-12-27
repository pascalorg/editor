'use client'

import { usePascalI18n } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { memo } from 'react'
import useAlignmentGuides, {
  type DraftGuideLine,
  type PlanBindingSnapMarker,
} from '../../store/use-alignment-guides'
import useOpeningGuides from '../../store/use-opening-guides'
import { formatMeasurement } from '../editor/measurement-pill'
import { useFloorplanRender } from './floorplan-render-context'
import { FloorplanSurfaceGuideLayer } from './floorplan-surface-guide-layer'

/**
 * Figma-style alignment guides for the 2D floor plan.
 *
 * Subscribes to the editor-local `useAlignmentGuides` store (separate
 * from the core store the 3D layer reads). Guides come in
 * building-local meters, so the layer is mounted INSIDE the rotated
 * `<g data-floorplan-scene>` — the SVG transform that takes the rest
 * of the floor-plan geometry from local → screen carries the guide
 * lines too. Pill labels are counter-rotated by `sceneRotationDeg`
 * (from `FloorplanRenderProvider`) so they stay upright even when the
 * scene `<g>` is rotated by building rotation.
 *
 * Each guide renders as a red line between the moving and matched
 * candidate anchors with small `×` end-caps. A distance pill is drawn
 * at the midpoint when the perpendicular gap is non-zero.
 *
 * Stroke widths and handle radii are scaled by `unitsPerPixel` so they
 * stay a constant size on screen no matter the zoom.
 *
 * A wall pulled from a wall end (and the run it continues) publishes its
 * projection guides beside them (`useAlignmentGuides.draft`): dashed lines —
 * the extension of the wall it comes from in amber, lines through other walls'
 * ends in indigo, lines through the run's start in emerald — and a ringed ✕
 * where two of them cross, matching the 3D layer.
 */
export const FloorplanAlignmentGuideLayer = memo(function FloorplanAlignmentGuideLayer({
  unitsPerPixel,
}: {
  /** The plan's live scale, which keeps a wall draft's guides screen-sized. */
  unitsPerPixel?: number
}) {
  const i18n = usePascalI18n()
  const surfaceGuides = useOpeningGuides((s) => s.guides)
  const guides = useAlignmentGuides((s) => s.guides)
  const draft = useAlignmentGuides((s) => s.draft)
  const bindingSnap = useAlignmentGuides((s) => s.bindingSnap)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const ctx = useFloorplanRender()

  if (guides.length === 0 && surfaceGuides.length === 0 && !draft && !bindingSnap) return null

  const upp = ctx?.unitsPerPixel ?? 0.01
  const draftUpp = unitsPerPixel ?? upp
  const sceneRot = ctx?.sceneRotationDeg ?? 0

  // Pixel-budgeted sizes converted to world meters so visuals stay
  // constant across zoom. Numbers picked to mirror Figma's snap chrome.
  const stroke = 1.5 * upp
  const xCapSize = 4 * upp
  const pillFontSize = 11 * upp
  const pillPadX = 5 * upp
  const pillPadY = 3 * upp
  const pillRadius = 3 * upp
  const pillOffset = 8 * upp

  const color = '#ef4444' // tailwind red-500 — matches Figma's snap red

  return (
    <g pointerEvents="none">
      <FloorplanSurfaceGuideLayer
        guides={surfaceGuides}
        unit={unit}
        metricNotation={metricNotation}
        upp={upp}
        rotation={sceneRot}
      />
      {draft?.lines.map((line, i) => (
        <line
          key={`draft-${i}`}
          stroke={DRAFT_GUIDE_COLORS[line.kind]}
          strokeDasharray={`${6 * draftUpp} ${4 * draftUpp}`}
          strokeLinecap="round"
          strokeWidth={1.5 * draftUpp}
          x1={line.from[0]}
          x2={line.to[0]}
          y1={line.from[1]}
          y2={line.to[1]}
        />
      ))}
      {draft?.intersections.map((point, i) => (
        <g
          key={`draft-x-${i}`}
          stroke={DRAFT_GUIDE_COLORS.alignment}
          strokeLinecap="round"
          strokeWidth={1.5 * draftUpp}
        >
          <circle
            cx={point[0]}
            cy={point[1]}
            fill="#ffffff"
            fillOpacity={0.85}
            r={5.5 * draftUpp}
          />
          <line
            x1={point[0] - 3 * draftUpp}
            x2={point[0] + 3 * draftUpp}
            y1={point[1] - 3 * draftUpp}
            y2={point[1] + 3 * draftUpp}
          />
          <line
            x1={point[0] - 3 * draftUpp}
            x2={point[0] + 3 * draftUpp}
            y1={point[1] + 3 * draftUpp}
            y2={point[1] - 3 * draftUpp}
          />
        </g>
      ))}
      {guides.map((guide, i) => {
        const { from, to, axis } = guide
        const midX = (from.x + to.x) / 2
        const midZ = (from.z + to.z) / 2
        const distMeters = guide.distance

        // Pill placed offset perpendicular to the guide's axis so it
        // doesn't sit on top of the line itself. For an X-axis guide
        // (vertical line) we offset along Z; for a Z-axis guide we
        // offset along X.
        const pillX = axis === 'x' ? midX + pillOffset : midX
        const pillZ = axis === 'z' ? midZ + pillOffset : midZ
        const distLabel = formatMeasurement(distMeters, unit, metricNotation)
        const charWidth = pillFontSize * 0.55
        const pillWidth = distLabel.length * charWidth + pillPadX * 2
        const pillHeight = pillFontSize + pillPadY * 2

        return (
          <g key={i}>
            <line stroke={color} strokeWidth={stroke} x1={from.x} x2={to.x} y1={from.z} y2={to.z} />
            <OutlineCap
              color={color}
              radius={xCapSize}
              stroke={stroke * 1.4}
              x={from.x}
              y={from.z}
            />
            <OutlineCap color={color} radius={xCapSize} stroke={stroke * 1.4} x={to.x} y={to.z} />
            {distMeters > 1e-4 && (
              // Counter-rotate the pill so it stays upright when the
              // scene `<g>` is rotated by building rotation. SVG's
              // `transform` runs in the local coord system, so the
              // rotation pivots around the pill's center.
              <g transform={`rotate(${-sceneRot} ${pillX} ${pillZ})`}>
                <rect
                  fill={color}
                  height={pillHeight}
                  rx={pillRadius}
                  ry={pillRadius}
                  width={pillWidth}
                  x={pillX - pillWidth / 2}
                  y={pillZ - pillHeight / 2}
                />
                <text
                  fill="#ffffff"
                  fontFamily="-apple-system, system-ui, sans-serif"
                  fontSize={pillFontSize}
                  fontWeight={500}
                  textAnchor="middle"
                  x={pillX}
                  y={pillZ + pillFontSize * 0.35}
                >
                  {distLabel}
                </text>
              </g>
            )}
          </g>
        )
      })}
      {bindingSnap ? (
        <BindingSnapOverlay
          marker={bindingSnap}
          sceneRot={sceneRot}
          unbindLabel={i18n._({ id: 'editor.intent.unbindPreview', message: 'Unbind' })}
          upp={draftUpp}
        />
      ) : null}
    </g>
  )
})

function BindingSnapOverlay({
  marker,
  sceneRot,
  unbindLabel,
  upp,
}: {
  marker: PlanBindingSnapMarker
  sceneRot: number
  unbindLabel: string
  upp: number
}) {
  const isUnbind = marker.kind === 'unbind'
  const accent = isUnbind ? '#d97706' : '#6366f1'
  const radius = 5.5 * upp
  const stroke = 1.5 * upp
  const pillText = isUnbind ? unbindLabel : marker.label
  const pillFontSize = 10.5 * upp
  const pillPadX = 6 * upp
  const pillHeight = pillFontSize + 6 * upp
  const pillWidth = pillText ? pillText.length * pillFontSize * 0.56 + pillPadX * 2 : 0
  const [x, z] = marker.point

  return (
    <g>
      {marker.lines?.map((line, i) => (
        <line
          key={`bind-axis-${i}`}
          stroke={accent}
          strokeDasharray={`${6 * upp} ${4 * upp}`}
          strokeLinecap="round"
          strokeWidth={stroke}
          x1={line.from[0]}
          x2={line.to[0]}
          y1={line.from[1]}
          y2={line.to[1]}
        />
      ))}
      <circle
        cx={x}
        cy={z}
        data-snap-datums={marker.datums.map((d) => `${d.target}#${d.feature}`).join(',')}
        data-snap-marker={isUnbind ? 'unbind' : 'filled'}
        fill={isUnbind ? 'none' : accent}
        r={radius}
        stroke={isUnbind ? accent : '#ffffff'}
        strokeDasharray={isUnbind ? `${3 * upp} ${2 * upp}` : undefined}
        strokeWidth={stroke}
      />
      {pillText ? (
        <g
          transform={`translate(${x} ${z}) rotate(${-sceneRot}) translate(${10 * upp} ${-12 * upp})`}
        >
          <rect
            fill={accent}
            height={pillHeight}
            rx={pillHeight / 2}
            width={pillWidth}
            x={0}
            y={-pillHeight / 2}
          />
          <text
            dominantBaseline="middle"
            fill="#ffffff"
            fontFamily="-apple-system, system-ui, sans-serif"
            fontSize={pillFontSize}
            fontWeight={600}
            x={pillPadX}
            y={0}
          >
            {pillText}
          </text>
        </g>
      ) : null}
    </g>
  )
}

const DRAFT_GUIDE_COLORS: Record<DraftGuideLine['kind'], string> = {
  extension: '#f59e0b', // amber-500
  alignment: '#6366f1', // indigo-500 — the snap marker's colour
  'run-start': '#10b981', // emerald-500 — the pull grip's colour
}

function OutlineCap({
  color,
  radius,
  stroke,
  x,
  y,
}: {
  color: string
  radius: number
  stroke: number
  x: number
  y: number
}) {
  return (
    <circle
      cx={x}
      cy={y}
      data-snap-marker="outline"
      fill="none"
      r={radius}
      stroke={color}
      strokeWidth={stroke}
    />
  )
}
