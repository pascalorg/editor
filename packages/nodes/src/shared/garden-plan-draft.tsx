'use client'

import { useFloorplanDraftPreview } from '@pascal-app/editor'
import { useEffect } from 'react'

type Point = [number, number]

/**
 * Tell the plan where the pointer is over it (the SVG's own pixels), so its badge with the
 * tool's icon follows. A garden plan tool takes the pointer moves before the panel sees them,
 * so it must say this itself.
 */
export function publishGardenPlanPointer(
  svg: SVGSVGElement,
  event: Pick<PointerEvent, 'clientX' | 'clientY'>,
) {
  const rect = svg.getBoundingClientRect()
  useFloorplanDraftPreview
    .getState()
    .setCursorPosition({ x: event.clientX - rect.left, y: event.clientY - rect.top })
}

/**
 * The target under the pointer on the plan: the plan's own (the one the wall and slab tools
 * show), at the point a click would use, in plan metres. Cleared when the tool leaves.
 */
export function useGardenPlanTarget(point: Point | null) {
  const x = point?.[0]
  const y = point?.[1]
  useEffect(() => {
    useFloorplanDraftPreview
      .getState()
      .setCursorPoint(x === undefined || y === undefined ? null : [x, y])
  }, [x, y])
  useEffect(
    () => () => {
      const preview = useFloorplanDraftPreview.getState()
      preview.setCursorPoint(null)
      preview.setCursorPosition(null)
    },
    [],
  )
}
