'use client'

import {
  type FloorplanToolContext,
  installBrushInput,
  TOOL_INVALID_COLOR,
} from '@pascal-app/editor'
import { useEffect, useRef, useState } from 'react'
import { publishGardenPlanPointer, useGardenPlanTarget } from '../shared/garden-plan-draft'
import { planToSite, siteFloorplanFrame, siteFrame, siteToPlan } from '../shared/site-frame'
import { lawnBrushColor, useLawnAuthoring } from './brush'
import { useLawnBrush } from './brush-feedback'

type Point = [number, number]
type LawnSettings = ReturnType<typeof useLawnAuthoring.getState>

function PlanLawnBrushCursor({ cursor, settings }: { cursor: Point; settings: LawnSettings }) {
  return (
    <>
      {[0.25, 0.5, 0.75, 1].map((fraction) => (
        <circle
          key={fraction}
          cx={cursor[0]}
          cy={cursor[1]}
          r={settings.radiusM * fraction}
          fill={lawnBrushColor[settings.effect]}
          fillOpacity={0.035}
          stroke={lawnBrushColor[settings.effect]}
          strokeOpacity={(1 - fraction * 0.7) * 0.6}
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
          pointerEvents="none"
        />
      ))}
    </>
  )
}

/** The brush on the plan: the plan's own target at its centre, and the ring in its effect's colour. */
function PlanLawnBrush({
  cursor,
  settings,
  message,
}: {
  cursor: Point | null
  settings: LawnSettings
  message: string | null
}) {
  useGardenPlanTarget(cursor)
  return (
    <>
      {cursor && <PlanLawnBrushCursor cursor={cursor} settings={settings} />}
      {message && cursor && (
        <text
          fill={TOOL_INVALID_COLOR}
          fontSize={0.18}
          pointerEvents="none"
          x={cursor[0]}
          y={cursor[1] - 0.25}
        >
          {message}
        </text>
      )}
    </>
  )
}

/**
 * The lawn brush on the plan. The outline is drawn by the draw-area family; while the tool paints,
 * the shared brush gesture owns the pointer and this view only maps plan points to Site space.
 */
export default function FloorplanLawnTool(context: FloorplanToolContext) {
  const groupRef = useRef<SVGGElement>(null)
  const frame = siteFrame(context.sceneApi, context.activeLevelId)
  const { building } = siteFloorplanFrame(
    frame?.building ?? null,
    context.activeLevelId,
    context.drawingType ?? 'floor-plan',
  )
  const settings = useLawnAuthoring()
  const { gesture, message } = useLawnBrush(frame?.site.id)
  const [cursor, setCursor] = useState<Point | null>(null)
  useEffect(() => {
    const group = groupRef.current
    const svg = group?.ownerSVGElement
    if (!group || !svg) return
    return installBrushInput({
      element: svg,
      gesture,
      point: (event) => {
        publishGardenPlanPointer(svg, event)
        const matrix = group.getScreenCTM()
        if (!matrix) return null
        const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse())
        return planToSite(building, [point.x, point.y])
      },
      hover: setCursor,
    })
  }, [gesture, building])
  return (
    <g ref={groupRef}>
      <PlanLawnBrush
        cursor={cursor ? siteToPlan(building, cursor) : null}
        message={message}
        settings={settings}
      />
    </g>
  )
}
