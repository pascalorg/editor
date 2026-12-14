'use client'

import { type FloorplanToolContext, useFloorplanRender } from '@pascal-app/editor'
import { useRef } from 'react'
import { GardenPlanDraft } from '../shared/garden-plan-draft'
import { useSiteFloorplanSvgInput } from '../shared/site-floorplan-draft'
import { planToSite, siteFloorplanFrame, siteFrame, siteToPlan } from '../shared/site-frame'
import { resolveHedgeDraftPoint, useHedgeDraft, useHedgeDraftController } from './draft'

/**
 * Draws a hedge on the plan, in the frame the drawing is in (a floor plan in its building's, a
 * site plan in the Site's); the points are kept in Site metres, as the 3D tool keeps them.
 */
export default function FloorplanHedgeTool(context: FloorplanToolContext) {
  const groupRef = useRef<SVGGElement>(null)
  const frame = siteFrame(context.sceneApi, context.activeLevelId)
  const { addPoint, error } = useHedgeDraftController({
    ...context,
    siteId: frame?.site.id,
    view: '2d',
  })
  const { building } = siteFloorplanFrame(
    frame?.building ?? null,
    context.activeLevelId,
    context.drawingType ?? 'floor-plan',
  )
  const resolve = (raw: [number, number], altKey: boolean) =>
    resolveHedgeDraftPoint(context.sceneApi.nodes(), planToSite(building, raw), altKey)
  useSiteFloorplanSvgInput({
    groupRef,
    allowButtonHeldHover: true,
    onMove: (raw, event) => {
      const { point, end } = resolve(raw, event.altKey)
      useHedgeDraft.setState({ hover: point, end: end?.point ?? null })
    },
    onLeave: () => useHedgeDraft.setState({ hover: null, end: null }),
    onClick: (raw, event) => {
      const { point, end } = resolve(raw, event.altKey)
      addPoint(point, end)
    },
  })
  const draft = useHedgeDraft()
  const unitsPerPixel = useFloorplanRender()?.unitsPerPixel ?? 0.01
  const end = draft.end ? siteToPlan(building, draft.end) : null
  return (
    <g ref={groupRef}>
      <GardenPlanDraft
        closed={false}
        hover={draft.hover ? siteToPlan(building, draft.hover) : null}
        message={error}
        points={draft.points.map((point) => siteToPlan(building, point))}
      />
      {end && (
        // The ring round a snapped hedge end, the 3D tool's in screen pixels.
        <circle
          cx={end[0]}
          cy={end[1]}
          fill="none"
          pointerEvents="none"
          r={7 * unitsPerPixel}
          stroke="#22c55e"
          strokeWidth={3 * unitsPerPixel}
        />
      )}
    </g>
  )
}
