'use client'

import {
  buildMeasurementAngleArcPoints,
  emitter,
  formatAngleRadians,
  formatAreaLabel,
  formatLinearMeasurement,
  formatNumber,
  formatVolumeLabel,
  getLinearUnitLabel,
  measurementAngle,
  measurementArea,
  measurementDistance,
  measurementPerimeter,
  measurementPrismVolume,
  metersToLinearUnit,
  parseLinearMeasurementInput,
  TUNING,
  useLocale,
  useScene,
} from '@pascal-app/core'
import {
  MEASUREMENT_ACTIVE_COLOR,
  measurementPolygonLabelAnchor,
  useViewer,
} from '@pascal-app/viewer'
import { resolveFloorplanLabelAngle } from '@pascal-app/viewer/ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { HeldPress } from '../../lib/held-press'
import {
  holdMeasurementPoint,
  measurementVertexSnapAnchors,
} from '../../lib/measurement-point-drag'
import { closestPlanVertexIndex, createPlanPicker } from '../../lib/plan-pick'
import { clearSurfacePlanSnapFeedback, showPlanWallSnap } from '../../lib/surface-plan-snap'
import useEditor from '../../store/use-editor'
import {
  commitMeasurementDraft,
  type MeasurementPoint,
  measurementPolygonMidpoints,
  useMeasurementDraft,
} from '../../store/use-measurement-draft'
import { FloorplanQuickMeasureLayer } from './floorplan-quick-measure-layer'
import { useFloorplanRender } from './floorplan-render-context'

const DRAFT_COLOR = MEASUREMENT_ACTIVE_COLOR
const X_AXIS_COLOR = '#ef4444'
const Z_AXIS_COLOR = '#3b82f6'
const RETICLE_COLOR = MEASUREMENT_ACTIVE_COLOR
const AXIS_GUIDE_HALF_LENGTH_PX = 1_200

export function formatMeasurementInputValue(value: number, locale: string): string {
  return formatNumber(value, { locale, max: 3 })
}

function isMeasurementKind(
  value: unknown,
): value is 'distance' | 'angle' | 'area' | 'perimeter' | 'volume' {
  return (
    value === 'distance' ||
    value === 'angle' ||
    value === 'area' ||
    value === 'perimeter' ||
    value === 'volume'
  )
}

function closeBaseAndMaybeCommit(): boolean {
  const draft = useMeasurementDraft.getState()
  if (draft.kind === 'distance' || draft.kind === 'angle') return false
  if (!draft.closeBase('2d', [0, 1, 0])) return false
  if (draft.kind === 'area' || draft.kind === 'perimeter') commitMeasurementDraft('2d')
  return true
}

function isExtrusionControlTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.closest('[data-measurement-extrusion-control]') !== null
  )
}

function FloorplanDraftLabel({
  angle = 0,
  appearance = 'plate',
  background,
  border,
  offsetPx = 0,
  point,
  sceneRotationDeg,
  screenUpright = false,
  text,
  textColor,
  unitsPerPixel,
}: {
  angle?: number
  appearance?: 'plate' | 'outlined'
  background: string
  border: string
  offsetPx?: number
  point: MeasurementPoint
  sceneRotationDeg: number
  screenUpright?: boolean
  text: string
  textColor: string
  unitsPerPixel: number
}) {
  const labelUnitsPerPixel = Math.max(unitsPerPixel, 1e-6)
  const fontSize = labelUnitsPerPixel * (appearance === 'outlined' ? 12 : 10)
  const padX = labelUnitsPerPixel * 6
  const padY = labelUnitsPerPixel * 3
  const plateWidth = text.length * labelUnitsPerPixel * 6.2 + padX * 2
  const plateHeight = fontSize + padY * 2
  const localAngleDeg = resolveFloorplanLabelAngle(angle, sceneRotationDeg, screenUpright)

  return (
    <g
      pointerEvents="none"
      transform={`translate(${point[0]} ${point[2]}) rotate(${localAngleDeg}) translate(0 ${-offsetPx * labelUnitsPerPixel})`}
    >
      {appearance === 'outlined' ? null : (
        <rect
          fill={background}
          height={plateHeight}
          opacity={0.94}
          rx={labelUnitsPerPixel * 4}
          ry={labelUnitsPerPixel * 4}
          stroke={border}
          strokeWidth={labelUnitsPerPixel * 0.7}
          vectorEffect="non-scaling-stroke"
          width={plateWidth}
          x={-plateWidth / 2}
          y={-plateHeight / 2}
        />
      )}
      <text
        dominantBaseline="middle"
        fill={appearance === 'outlined' ? '#ffffff' : textColor}
        fontFamily={
          appearance === 'outlined'
            ? 'system-ui, -apple-system, sans-serif'
            : 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
        }
        fontSize={fontSize}
        fontWeight={appearance === 'outlined' ? '500' : '600'}
        paintOrder={appearance === 'outlined' ? 'stroke' : undefined}
        stroke={appearance === 'outlined' ? border : undefined}
        strokeLinecap={appearance === 'outlined' ? 'round' : undefined}
        strokeLinejoin={appearance === 'outlined' ? 'round' : undefined}
        strokeWidth={appearance === 'outlined' ? fontSize * 0.35 : undefined}
        textAnchor="middle"
      >
        {text}
      </text>
    </g>
  )
}

function FloorplanExtrusionControl({
  center,
  sceneRotationDeg,
  unitsPerPixel,
}: {
  center: MeasurementPoint
  sceneRotationDeg: number
  unitsPerPixel: number
}) {
  const unit = useViewer((state) => state.unit)
  const locale = useLocale()
  const extrusionHeight = useMeasurementDraft((state) => state.extrusionHeight)
  const points = useMeasurementDraft((state) => state.points)
  const baseNormal = useMeasurementDraft((state) => state.baseNormal)
  const [value, setValue] = useState(() =>
    extrusionHeight === 0
      ? ''
      : formatMeasurementInputValue(metersToLinearUnit(extrusionHeight, unit), locale),
  )

  useEffect(() => {
    const height = useMeasurementDraft.getState().extrusionHeight
    setValue(
      height === 0 ? '' : formatMeasurementInputValue(metersToLinearUnit(height, unit), locale),
    )
  }, [locale, unit])

  const width = 260 * unitsPerPixel
  const height = 72 * unitsPerPixel
  const x = center[0] - width / 2
  const y = center[2] - height / 2

  const commit = () => {
    const meters = parseLinearMeasurementInput(value, unit, locale)
    if (meters === null) {
      useMeasurementDraft.getState().setExtrusionHeight('2d', 0)
      return
    }
    useMeasurementDraft.getState().setExtrusionHeight('2d', meters)
    const draft = useMeasurementDraft.getState()
    if (draft.finishExtrusion('2d')) commitMeasurementDraft('2d')
  }
  const extrusion: MeasurementPoint = baseNormal
    ? [
        baseNormal[0] * extrusionHeight,
        baseNormal[1] * extrusionHeight,
        baseNormal[2] * extrusionHeight,
      ]
    : [0, 0, 0]
  const volumeLabel = formatVolumeLabel(measurementPrismVolume(points, extrusion), unit)

  return (
    <g transform={`rotate(${-sceneRotationDeg} ${center[0]} ${center[2]})`}>
      <foreignObject
        data-measurement-extrusion-control
        height={height}
        overflow="visible"
        pointerEvents="auto"
        width={width}
        x={x}
        y={y}
      >
        <div
          className="flex h-full w-full items-center gap-1.5 rounded-md border border-border/70 bg-background/95 p-1.5 text-foreground shadow-lg"
          data-measurement-extrusion-control
          onClick={(event) => {
            event.stopPropagation()
            event.nativeEvent.stopImmediatePropagation()
          }}
          onPointerDown={(event) => {
            event.stopPropagation()
            event.nativeEvent.stopImmediatePropagation()
          }}
        >
          <label className="sr-only" htmlFor="measurement-extrusion-height">
            Extrusion height
          </label>
          <div className="relative min-w-0 flex-1">
            <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center font-medium text-muted-foreground text-xs">
              H
            </span>
            <input
              aria-label="Extrusion height"
              className="h-8 w-full rounded-md border border-border bg-background pr-7 pl-6 text-sm outline-none focus:border-cyan-400"
              id="measurement-extrusion-height"
              inputMode="decimal"
              onChange={(event) => {
                const next = event.target.value
                setValue(next)
                const meters = parseLinearMeasurementInput(next, unit, locale)
                if (meters !== null) {
                  useMeasurementDraft.getState().setExtrusionHeight('2d', meters)
                } else {
                  useMeasurementDraft.getState().setExtrusionHeight('2d', 0)
                }
              }}
              onKeyDown={(event) => {
                event.stopPropagation()
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commit()
                }
              }}
              placeholder="0"
              step="0.1"
              type="text"
              value={value}
            />
            <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-muted-foreground text-xs">
              {getLinearUnitLabel(unit)}
            </span>
          </div>
          <span className="shrink-0 font-mono font-semibold text-[11px] tabular-nums text-foreground">
            V {volumeLabel}
          </span>
          <button
            className="h-8 shrink-0 rounded-full bg-cyan-500 px-3 font-medium text-black text-xs disabled:cursor-not-allowed disabled:opacity-40"
            disabled={Math.abs(extrusionHeight) < 0.001}
            onClick={commit}
            type="button"
          >
            Create
          </button>
        </div>
      </foreignObject>
    </g>
  )
}

export function FloorplanMeasurementToolLayer() {
  const groupRef = useRef<SVGGElement>(null)
  const heldPoint = useRef<HeldPress | null>(null)
  const mode = useEditor((state) => state.mode)
  const tool = useEditor((state) => state.tool)
  const storedKind = useEditor((state) => state.toolDefaults.measurement?.kind)
  const kind = isMeasurementKind(storedKind) ? storedKind : 'distance'
  const smartActive = mode === 'build' && tool === 'measurement' && storedKind === 'smart'
  const active = mode === 'build' && tool === 'measurement' && isMeasurementKind(storedKind)
  const renderContext = useFloorplanRender()
  const points = useMeasurementDraft((state) => state.points)
  const hover = useMeasurementDraft((state) => state.hover)
  const hoverOwner = useMeasurementDraft((state) => state.hoverOwner)
  const owner = useMeasurementDraft((state) => state.owner)
  const stage = useMeasurementDraft((state) => state.stage)
  const axisGuide = useMeasurementDraft((state) => state.axisGuide)
  const vertexDrag = useMeasurementDraft((state) => state.vertexDrag)
  const baseNormal = useMeasurementDraft((state) => state.baseNormal)
  const extrusionHeight = useMeasurementDraft((state) => state.extrusionHeight)
  const error = useMeasurementDraft((state) => state.error)
  const draftLevelId = useMeasurementDraft((state) => state.levelId)
  const activeLevelId = useViewer((state) => state.selection.levelId)
  const unit = useViewer((state) => state.unit)
  const metricNotation = useViewer((state) => state.metricNotation)

  useEffect(() => {
    if (active) {
      heldPoint.current?.cancel()
      useMeasurementDraft.getState().setKind(kind)
    }
  }, [active, kind])

  useEffect(() => {
    const draft = useMeasurementDraft.getState()
    if (draft.levelId && draft.levelId !== activeLevelId) {
      heldPoint.current?.cancel()
      draft.reset()
    }
  }, [activeLevelId])

  useEffect(() => {
    const group = groupRef.current
    const svg = group?.ownerSVGElement
    if (!(active && group && svg) || owner === '3d') return
    const pick = createPlanPicker(group, activeLevelId, { fallback: 'projected' })

    const consume = (event: MouseEvent | PointerEvent) => {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    }

    const resolveEventPoint = (event: MouseEvent, anchors?: readonly MeasurementPoint[]) => {
      const draft = useMeasurementDraft.getState()
      const result = pick(
        event,
        useScene.getState().nodes,
        anchors ?? draft.points.slice(-1),
        draft.axisGuide,
      )
      if (result) showPlanWallSnap(result.surface)
      return result
    }

    const onPointerDown = (event: PointerEvent) => {
      const draft = useMeasurementDraft.getState()
      if (event.button !== 0 || (draft.owner && draft.owner !== '2d')) return
      if (isExtrusionControlTarget(event.target)) return
      consume(event)
      if (draft.owner !== '2d' || draft.stage !== 'collecting' || draft.vertexDrag) return
      if (draft.kind === 'distance') return
      const polygon = draft.kind === 'area' || draft.kind === 'perimeter' || draft.kind === 'volume'
      const threshold = event.pointerType === 'touch' ? 22 : TUNING.measure.pointPx
      const vertexIndex = closestPlanVertexIndex(group, event, draft.points, threshold)
      const midpointIndex =
        vertexIndex === null && polygon
          ? closestPlanVertexIndex(
              group,
              event,
              measurementPolygonMidpoints(draft.points).map((midpoint) => midpoint.point),
              event.pointerType === 'touch' ? 18 : TUNING.measure.middlePx,
            )
          : null
      if (vertexIndex === null && midpointIndex === null) return
      heldPoint.current = holdMeasurementPoint({
        owner: '2d',
        press: event,
        source: vertexIndex !== null ? 'vertex' : 'midpoint',
        index: vertexIndex ?? midpointIndex!,
        read: resolveEventPoint,
      })
    }

    const onPointerMove = (event: PointerEvent) => {
      const draft = useMeasurementDraft.getState()
      if (draft.owner && draft.owner !== '2d') return

      if (heldPoint.current?.active) return
      if (draft.stage !== 'collecting') return
      const resolved = resolveEventPoint(event)
      draft.setHover('2d', resolved?.hit ?? null, resolved?.guide ?? null)
    }

    const onPointerLeave = (event: PointerEvent) => {
      // Capture also hears the preview line under the pointer when it is taken away.
      if (event.target !== svg || heldPoint.current?.active) return
      clearSurfacePlanSnapFeedback()
      const draft = useMeasurementDraft.getState()
      if (!draft.owner || draft.owner === '2d') draft.setHover('2d', null)
    }

    const onClick = (event: MouseEvent) => {
      const draft = useMeasurementDraft.getState()
      if (event.button !== 0 || (draft.owner && draft.owner !== '2d')) return
      if (isExtrusionControlTarget(event.target)) return
      consume(event)
      if (event.detail > 1 || draft.stage !== 'collecting') return

      const vertexIndex =
        draft.kind === 'distance' ? null : closestPlanVertexIndex(group, event, draft.points)
      if (vertexIndex !== null) {
        if (vertexIndex === 0 && draft.points.length >= 3 && draft.kind !== 'angle') {
          closeBaseAndMaybeCommit()
        }
        return
      }
      const resolved = resolveEventPoint(event)
      if (!resolved) return
      if (!draft.addPoint('2d', resolved.hit.point, resolved.hit.anchor)) return
      if (useMeasurementDraft.getState().stage === 'ready') commitMeasurementDraft('2d')
    }

    const onDoubleClick = (event: MouseEvent) => {
      const draft = useMeasurementDraft.getState()
      if (draft.owner !== '2d' || draft.stage !== 'collecting') return
      if (draft.kind === 'distance' || draft.kind === 'angle') return
      if (isExtrusionControlTarget(event.target)) return
      consume(event)
      closeBaseAndMaybeCommit()
    }

    emitter.on('tool:cancel', clearSurfacePlanSnapFeedback)
    svg.addEventListener('pointerdown', onPointerDown, true)
    svg.addEventListener('pointermove', onPointerMove, true)
    svg.addEventListener('pointerleave', onPointerLeave, true)
    svg.addEventListener('click', onClick, true)
    svg.addEventListener('dblclick', onDoubleClick, true)
    window.addEventListener('blur', clearSurfacePlanSnapFeedback)
    return () => {
      heldPoint.current?.cancel('unmount')
      clearSurfacePlanSnapFeedback()
      emitter.off('tool:cancel', clearSurfacePlanSnapFeedback)
      svg.removeEventListener('pointerdown', onPointerDown, true)
      svg.removeEventListener('pointermove', onPointerMove, true)
      svg.removeEventListener('pointerleave', onPointerLeave, true)
      svg.removeEventListener('click', onClick, true)
      svg.removeEventListener('dblclick', onDoubleClick, true)
      window.removeEventListener('blur', clearSurfacePlanSnapFeedback)
    }
  }, [active, activeLevelId, owner])

  const preview = useMemo(() => {
    const livePoints =
      stage === 'collecting' && hover && !vertexDrag ? [...points, hover.point] : points
    const planPoints = livePoints.map((point) => ({ x: point[0], y: point[2] }))
    const polygonPoints = planPoints.map((point) => `${point.x},${point.y}`).join(' ')
    const angleArc =
      kind === 'angle' && livePoints.length >= 3
        ? buildMeasurementAngleArcPoints(livePoints[0]!, livePoints[1]!, livePoints[2]!)
        : []
    const angleArcPoints = angleArc.map((point) => `${point[0]},${point[2]}`).join(' ')
    const first = planPoints[0]
    const last = planPoints[planPoints.length - 1]
    const center = measurementPolygonLabelAnchor(points)
    const polygon = kind === 'area' || kind === 'perimeter' || kind === 'volume'
    const midpointHandles =
      polygon && stage === 'collecting' && !vertexDrag ? measurementPolygonMidpoints(points) : []
    const activeEdges: Array<[MeasurementPoint, MeasurementPoint]> = vertexDrag
      ? measurementVertexSnapAnchors(points, vertexDrag.index, polygon).map((neighbor) => [
          neighbor,
          points[vertexDrag.index]!,
        ])
      : []
    let label: {
      angle: number
      point: MeasurementPoint
      screenUpright: boolean
      text: string
    } | null = null
    let segmentLabel: { angle: number; point: MeasurementPoint; text: string } | null = null

    if (kind === 'distance' && livePoints.length >= 2) {
      const start = livePoints[0]!
      const end = livePoints[livePoints.length - 1]!
      label = {
        angle: Math.atan2(end[2] - start[2], end[0] - start[0]),
        point: [(start[0] + end[0]) / 2, 0, (start[2] + end[2]) / 2],
        screenUpright: false,
        text: formatLinearMeasurement(measurementDistance(start, end), unit, metricNotation),
      }
    } else if (kind === 'angle' && livePoints.length >= 3) {
      const anglePoints = livePoints.slice(0, 3) as [
        MeasurementPoint,
        MeasurementPoint,
        MeasurementPoint,
      ]
      label = {
        angle: 0,
        point: angleArc[Math.floor(angleArc.length / 2)] ?? anglePoints[1],
        screenUpright: true,
        text: formatAngleRadians(measurementAngle(...anglePoints)),
      }
    } else if ((kind === 'area' || kind === 'perimeter') && livePoints.length >= 3) {
      const liveCenter = measurementPolygonLabelAnchor(livePoints)
      if (liveCenter) {
        label = {
          angle: 0,
          point: liveCenter,
          screenUpright: true,
          text:
            kind === 'area'
              ? `A ${formatAreaLabel(measurementArea(livePoints), unit)}`
              : `P ${formatLinearMeasurement(measurementPerimeter(livePoints), unit, metricNotation)}`,
        }
      }
    } else if (kind === 'volume' && center && baseNormal) {
      const extrusion: MeasurementPoint = [
        baseNormal[0] * extrusionHeight,
        baseNormal[1] * extrusionHeight,
        baseNormal[2] * extrusionHeight,
      ]
      if (stage !== 'extruding') {
        label = {
          angle: 0,
          point: center,
          screenUpright: true,
          text: `V ${formatVolumeLabel(measurementPrismVolume(points, extrusion), unit)}`,
        }
      }
    }

    if (kind !== 'distance' && stage === 'collecting') {
      const segmentEnd = vertexDrag ? points[vertexDrag.index] : hover?.point
      const segmentStart = vertexDrag
        ? (axisGuide?.from ?? points[(vertexDrag.index - 1 + points.length) % points.length])
        : points.at(-1)
      if (segmentStart && segmentEnd && measurementDistance(segmentStart, segmentEnd) > 1e-6) {
        segmentLabel = {
          angle: Math.atan2(segmentEnd[2] - segmentStart[2], segmentEnd[0] - segmentStart[0]),
          point: [
            (segmentStart[0] + segmentEnd[0]) / 2,
            (segmentStart[1] + segmentEnd[1]) / 2,
            (segmentStart[2] + segmentEnd[2]) / 2,
          ],
          text: formatLinearMeasurement(
            measurementDistance(segmentStart, segmentEnd),
            unit,
            metricNotation,
          ),
        }
      }
    }

    return {
      activeEdges,
      angleArcPoints,
      center,
      first,
      label,
      last,
      livePoints,
      midpointHandles,
      planPoints,
      polygonPoints,
      segmentLabel,
    }
  }, [
    axisGuide,
    baseNormal,
    extrusionHeight,
    hover,
    kind,
    metricNotation,
    points,
    stage,
    unit,
    vertexDrag,
  ])

  if (smartActive) return <FloorplanQuickMeasureLayer />
  if (!active || (draftLevelId && draftLevelId !== activeLevelId)) return null
  const unitsPerPixel = renderContext?.unitsPerPixel ?? 0.01
  const sceneRotationDeg = renderContext?.sceneRotationDeg ?? 0
  const anchorRadius = 4.5 * unitsPerPixel
  const labelFontSize = 12 * unitsPerPixel
  const reticleRadius = 16 * unitsPerPixel
  const reticleInnerRadius = 9 * unitsPerPixel
  const cornerSnap = hover?.semantic?.snapKind === 'endpoint'
  const reticleColor = axisGuide?.snapped
    ? axisGuide.axis === 'x'
      ? X_AXIS_COLOR
      : axisGuide.axis === 'z'
        ? Z_AXIS_COLOR
        : RETICLE_COLOR
    : hover?.semantic
      ? '#22c55e'
      : RETICLE_COLOR
  const distanceStrokeColor =
    kind === 'distance' && axisGuide?.snapped
      ? axisGuide.axis === 'x'
        ? X_AXIS_COLOR
        : Z_AXIS_COLOR
      : DRAFT_COLOR
  const guideAnchor = vertexDrag && axisGuide ? axisGuide.from : points.at(-1)
  const guideHalfLength = AXIS_GUIDE_HALF_LENGTH_PX * unitsPerPixel
  const labelBackground = renderContext?.palette.measurementLabelBackground ?? '#0f172a'
  const labelText = renderContext?.palette.measurementLabelText ?? '#f8fafc'

  return (
    <g ref={groupRef}>
      {guideAnchor ? (
        <g pointerEvents="none">
          <line
            stroke={X_AXIS_COLOR}
            strokeDasharray={axisGuide?.axis === 'x' && axisGuide.snapped ? undefined : '6 5'}
            strokeOpacity={axisGuide?.axis === 'x' ? (axisGuide.snapped ? 1 : 0.8) : 0.28}
            strokeWidth={axisGuide?.axis === 'x' ? (axisGuide.snapped ? 3.5 : 2) : 1}
            vectorEffect="non-scaling-stroke"
            x1={guideAnchor[0] - guideHalfLength}
            x2={guideAnchor[0] + guideHalfLength}
            y1={guideAnchor[2]}
            y2={guideAnchor[2]}
          />
          <line
            stroke={Z_AXIS_COLOR}
            strokeDasharray={axisGuide?.axis === 'z' && axisGuide.snapped ? undefined : '6 5'}
            strokeOpacity={axisGuide?.axis === 'z' ? (axisGuide.snapped ? 1 : 0.8) : 0.28}
            strokeWidth={axisGuide?.axis === 'z' ? (axisGuide.snapped ? 3.5 : 2) : 1}
            vectorEffect="non-scaling-stroke"
            x1={guideAnchor[0]}
            x2={guideAnchor[0]}
            y1={guideAnchor[2] - guideHalfLength}
            y2={guideAnchor[2] + guideHalfLength}
          />
        </g>
      ) : null}
      {kind === 'distance' && preview.planPoints.length >= 2 ? (
        <line
          stroke={distanceStrokeColor}
          strokeLinecap="round"
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
          x1={preview.planPoints[0]!.x}
          x2={preview.planPoints[preview.planPoints.length - 1]!.x}
          y1={preview.planPoints[0]!.y}
          y2={preview.planPoints[preview.planPoints.length - 1]!.y}
        />
      ) : null}
      {kind === 'angle' && preview.planPoints.length >= 2 ? (
        <>
          <polyline
            fill="none"
            points={preview.polygonPoints}
            stroke={DRAFT_COLOR}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
          />
          {preview.angleArcPoints ? (
            <polyline
              fill="none"
              points={preview.angleArcPoints}
              stroke={DRAFT_COLOR}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={3}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </>
      ) : null}
      {(kind === 'area' || kind === 'perimeter' || kind === 'volume') &&
      preview.planPoints.length >= 2 ? (
        <>
          {kind !== 'perimeter' && preview.planPoints.length >= 3 ? (
            <polygon fill={DRAFT_COLOR} fillOpacity={0.12} points={preview.polygonPoints} />
          ) : null}
          <polyline
            fill="none"
            points={preview.polygonPoints}
            stroke={DRAFT_COLOR}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
          />
          {preview.first && preview.last ? (
            <line
              stroke={DRAFT_COLOR}
              strokeDasharray="5 4"
              strokeOpacity={0.65}
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
              x1={preview.last.x}
              x2={preview.first.x}
              y1={preview.last.y}
              y2={preview.first.y}
            />
          ) : null}
        </>
      ) : null}
      {preview.activeEdges.map(([start, end], index) => (
        <line
          key={`measurement-active-edge-${index}`}
          stroke="#f8fafc"
          strokeLinecap="round"
          strokeOpacity={0.95}
          strokeWidth={3}
          vectorEffect="non-scaling-stroke"
          x1={start[0]}
          x2={end[0]}
          y1={start[2]}
          y2={end[2]}
        />
      ))}
      {axisGuide ? (
        <g pointerEvents="none">
          <line
            stroke="#f8fafc"
            strokeOpacity={axisGuide.snapped ? 0.8 : 0.35}
            strokeWidth={4}
            vectorEffect="non-scaling-stroke"
            x1={axisGuide.from[0]}
            x2={axisGuide.to[0]}
            y1={axisGuide.from[2]}
            y2={axisGuide.to[2]}
          />
          <line
            stroke={axisGuide.axis === 'x' ? X_AXIS_COLOR : Z_AXIS_COLOR}
            strokeDasharray={axisGuide.snapped ? undefined : '5 4'}
            strokeOpacity={axisGuide.snapped ? 1 : 0.72}
            strokeWidth={axisGuide.snapped ? 2.5 : 1.75}
            vectorEffect="non-scaling-stroke"
            x1={axisGuide.from[0]}
            x2={axisGuide.to[0]}
            y1={axisGuide.from[2]}
            y2={axisGuide.to[2]}
          />
          <text
            dominantBaseline="central"
            fill={axisGuide.axis === 'x' ? X_AXIS_COLOR : Z_AXIS_COLOR}
            fontSize={labelFontSize}
            fontWeight="700"
            textAnchor="middle"
            transform={`rotate(${-sceneRotationDeg} ${axisGuide.to[0]} ${axisGuide.to[2]})`}
            x={axisGuide.to[0]}
            y={axisGuide.to[2] - 24 * unitsPerPixel}
          >
            {axisGuide.proximity ? 'ALIGN ' : ''}
            {axisGuide.axis.toUpperCase()}
          </text>
          {axisGuide.snapped ? (
            <>
              <circle
                cx={axisGuide.to[0]}
                cy={axisGuide.to[2]}
                fill={labelBackground}
                r={6 * unitsPerPixel}
                stroke={axisGuide.axis === 'x' ? X_AXIS_COLOR : Z_AXIS_COLOR}
                strokeWidth={3}
                vectorEffect="non-scaling-stroke"
              />
              <circle
                cx={axisGuide.to[0]}
                cy={axisGuide.to[2]}
                fill={axisGuide.axis === 'x' ? X_AXIS_COLOR : Z_AXIS_COLOR}
                r={2 * unitsPerPixel}
              />
            </>
          ) : null}
          {axisGuide.proximity && axisGuide.snapped ? (
            <circle
              cx={axisGuide.from[0]}
              cy={axisGuide.from[2]}
              fill={labelBackground}
              r={5 * unitsPerPixel}
              stroke={axisGuide.axis === 'x' ? X_AXIS_COLOR : Z_AXIS_COLOR}
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </g>
      ) : null}
      {points.map((point, index) => (
        <circle
          cx={point[0]}
          cy={point[2]}
          fill={vertexDrag?.index === index ? '#f8fafc' : DRAFT_COLOR}
          key={`measurement-draft-point-${index}`}
          pointerEvents="none"
          r={vertexDrag?.index === index ? anchorRadius * 1.2 : anchorRadius}
          stroke="white"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {preview.midpointHandles.map(({ edgeIndex, point }) => (
        <circle
          cx={point[0]}
          cy={point[2]}
          fill="#a3e635"
          key={`measurement-draft-midpoint-${edgeIndex}`}
          pointerEvents="none"
          r={3 * unitsPerPixel}
          stroke="white"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {hover && hoverOwner === '2d' ? (
        <g pointerEvents="none">
          {cornerSnap ? (
            <circle
              cx={hover.point[0]}
              cy={hover.point[2]}
              fill="none"
              r={reticleRadius + 6 * unitsPerPixel}
              stroke="#a3e635"
              strokeOpacity={0.9}
              strokeWidth={3}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          <circle
            cx={hover.point[0]}
            cy={hover.point[2]}
            fill="none"
            r={reticleRadius}
            stroke={reticleColor}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
          />
          <circle
            cx={hover.point[0]}
            cy={hover.point[2]}
            fill="none"
            r={reticleInnerRadius}
            stroke={reticleColor}
            strokeOpacity={0.72}
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
          />
          <line
            stroke={X_AXIS_COLOR}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            x1={hover.point[0] - reticleInnerRadius}
            x2={hover.point[0] + reticleInnerRadius}
            y1={hover.point[2]}
            y2={hover.point[2]}
          />
          <line
            stroke={Z_AXIS_COLOR}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            x1={hover.point[0]}
            x2={hover.point[0]}
            y1={hover.point[2] - reticleInnerRadius}
            y2={hover.point[2] + reticleInnerRadius}
          />
        </g>
      ) : null}
      {hover && hoverOwner === '2d' && hover.semantic ? (
        <FloorplanDraftLabel
          background={labelBackground}
          border="#22c55e"
          offsetPx={30}
          point={hover.point}
          sceneRotationDeg={sceneRotationDeg}
          screenUpright
          text={`${hover.semantic.label}${
            hover.semantic.length === null
              ? ''
              : ` · ${formatLinearMeasurement(hover.semantic.length, unit, metricNotation)}`
          }`}
          textColor={labelText}
          unitsPerPixel={unitsPerPixel}
        />
      ) : null}
      {preview.label ? (
        <FloorplanDraftLabel
          angle={preview.label.angle}
          appearance="outlined"
          background={labelBackground}
          border={DRAFT_COLOR}
          offsetPx={preview.label.screenUpright ? 0 : 14}
          point={preview.label.point}
          sceneRotationDeg={sceneRotationDeg}
          screenUpright={preview.label.screenUpright}
          text={preview.label.text}
          textColor={labelText}
          unitsPerPixel={unitsPerPixel}
        />
      ) : null}
      {preview.segmentLabel ? (
        <FloorplanDraftLabel
          angle={preview.segmentLabel.angle}
          background={labelBackground}
          border={DRAFT_COLOR}
          offsetPx={12}
          point={preview.segmentLabel.point}
          sceneRotationDeg={sceneRotationDeg}
          text={preview.segmentLabel.text}
          textColor={labelText}
          unitsPerPixel={unitsPerPixel}
        />
      ) : null}
      {error && preview.last ? (
        <FloorplanDraftLabel
          background={labelBackground}
          border="var(--destructive)"
          offsetPx={-16}
          point={[preview.last.x, 0, preview.last.y]}
          sceneRotationDeg={sceneRotationDeg}
          screenUpright
          text={error}
          textColor="var(--destructive)"
          unitsPerPixel={unitsPerPixel}
        />
      ) : null}
      {owner === '2d' && stage === 'extruding' && preview.center ? (
        <FloorplanExtrusionControl
          center={preview.center}
          sceneRotationDeg={sceneRotationDeg}
          unitsPerPixel={unitsPerPixel}
        />
      ) : null}
    </g>
  )
}

export default FloorplanMeasurementToolLayer
