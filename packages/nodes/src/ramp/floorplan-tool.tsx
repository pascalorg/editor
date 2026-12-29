'use client'

import { rampStations } from '@pascal-app/core'
import { clearSurfacePlanSnapFeedback, type FloorplanToolContext } from '@pascal-app/editor'
import { useEffect, useRef } from 'react'
import { useSiteFloorplanSvgInput } from '../shared/site-floorplan-draft'
import { siteFloorplanFrame, siteToPlan } from '../shared/site-frame'
import type { PlanPoint } from './centreline'
import {
  RampDraftControls,
  rampDraftLastPoint,
  useRampDraft,
  useRampDraftController,
} from './draft'
import { snapRampPlanPoint } from './snapping'

export default function FloorplanRampTool(context: FloorplanToolContext) {
  const groupRef = useRef<SVGGElement>(null)
  const { frame, addPoint, finish, draft, preview, previewError } = useRampDraftController({
    ...context,
    view: '2d',
  })
  const siteId = frame?.site.id
  const { building, activeLevelId } = siteFloorplanFrame(
    frame?.building ?? null,
    context.activeLevelId,
    context.drawingType ?? 'floor-plan',
  )
  const snap = (raw: PlanPoint, event: MouseEvent) =>
    snapRampPlanPoint(
      raw,
      rampDraftLastPoint(useRampDraft.getState()),
      building,
      activeLevelId,
      context.gridSnapStep,
      event.altKey,
    )
  useSiteFloorplanSvgInput({
    groupRef,
    ownsTarget: () => siteId !== undefined,
    allowButtonHeldHover: true,
    onMove: (raw, event) => useRampDraft.setState({ hover: snap(raw, event) }),
    onClick: (raw, event) => addPoint(snap(raw, event)),
    onDoubleClick: finish,
    onLeave: () => {
      useRampDraft.setState({ hover: null })
      clearSurfacePlanSnapFeedback()
    },
  })
  useEffect(() => clearSurfacePlanSnapFeedback, [])
  const points =
    preview && frame
      ? rampStations(preview).map((station) => siteToPlan(building, station.point))
      : []
  const hover = draft.hover && frame ? siteToPlan(building, draft.hover) : null
  const start = draft.start && frame ? siteToPlan(building, draft.start) : null
  return (
    <g ref={groupRef}>
      <g pointerEvents="none">
        {points.length > 1 && (
          <>
            <polyline
              fill="none"
              opacity={0.4}
              points={points.map((point) => point.join(',')).join(' ')}
              stroke="#38bdf8"
              strokeLinejoin="round"
              strokeWidth={draft.options.width}
            />
            <polyline
              fill="none"
              points={points.map((point) => point.join(',')).join(' ')}
              stroke="#0284c7"
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
            />
          </>
        )}
        {start && <circle cx={start[0]} cy={start[1]} fill="#0284c7" r={0.08} />}
        {hover && (
          <circle
            cx={hover[0]}
            cy={hover[1]}
            fill="none"
            r={0.12}
            stroke="#0284c7"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
          />
        )}
      </g>
      <RampDraftControls
        finish={finish}
        previewError={frame ? previewError : 'Choose a Site before drawing a ramp.'}
        view="2d"
      />
    </g>
  )
}
