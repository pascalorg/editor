'use client'

import type { FloorplanToolContext } from '@pascal-app/editor'
import { useRef } from 'react'
import { useSiteFloorplanSvgInput } from '../shared/site-floorplan-draft'
import { planToSite, siteFloorplanFrame, siteToPlan } from '../shared/site-frame'
import {
  TerrainBreakDraftControls,
  useTerrainBreakDraft,
  useTerrainBreakDraftController,
} from './draft'

export default function FloorplanTerrainBreakTool(context: FloorplanToolContext) {
  const groupRef = useRef<SVGGElement>(null)
  const { frame, line, addPoint } = useTerrainBreakDraftController({ ...context, view: '2d' })
  const { building } = siteFloorplanFrame(
    frame?.building ?? null,
    context.activeLevelId,
    context.drawingType ?? 'floor-plan',
  )
  useSiteFloorplanSvgInput({
    groupRef,
    allowButtonHeldHover: true,
    onMove: (raw) => useTerrainBreakDraft.setState({ hover: planToSite(building, raw) }),
    onClick: (raw) => addPoint(planToSite(building, raw)),
  })
  return (
    <g ref={groupRef}>
      <polyline
        fill="none"
        pointerEvents="none"
        points={line.map((point) => siteToPlan(building, point).join(',')).join(' ')}
        stroke="#0284c7"
        strokeWidth={2}
        vectorEffect="non-scaling-stroke"
      />
      <TerrainBreakDraftControls view="2d" />
    </g>
  )
}
