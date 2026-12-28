'use client'

import { type MouseEvent as ReactMouseEvent, useCallback } from 'react'
import { resolveGenericFloorplanGridEventPoint } from '../../lib/floorplan-grid-event-point'
import { resolveSlabPlanPointSnap } from '../../lib/slab-plan-snap'
import { isAngleSnapActive } from '../../store/use-editor'
import type { WallPlanPoint } from '../tools/wall/wall-drafting'

type UseFloorplanBackgroundPlacementArgs = {
  activePolygonDraftPoints: WallPlanPoint[]
  emitFloorplanGridEvent: (
    type: 'click' | 'double-click' | 'move',
    planPoint: WallPlanPoint,
    event: ReactMouseEvent<SVGSVGElement>,
  ) => void
  getSnappedFloorplanPoint: (point: WallPlanPoint) => WallPlanPoint
  handleZonePlacementPoint: (point: WallPlanPoint) => void

  isFreehandFenceActive: boolean
  isFloorplanGridInteractionActive: boolean

  isPolygonBuildActive: boolean
  levelId: string | null
  registryToolOwnsSnapping: boolean
  setCursorPoint: React.Dispatch<React.SetStateAction<WallPlanPoint | null>>
  snapPolygonDraftPoint: (args: {
    point: WallPlanPoint
    start?: WallPlanPoint
    angleSnap: boolean
  }) => WallPlanPoint
}

export function useFloorplanBackgroundPlacement({
  activePolygonDraftPoints,
  emitFloorplanGridEvent,

  getSnappedFloorplanPoint,

  handleZonePlacementPoint,

  isFreehandFenceActive,
  isFloorplanGridInteractionActive,

  isPolygonBuildActive,
  levelId,
  registryToolOwnsSnapping,
  setCursorPoint,
  snapPolygonDraftPoint,
}: UseFloorplanBackgroundPlacementArgs) {
  const handleBackgroundPlacementClick = useCallback(
    (planPoint: WallPlanPoint, event: ReactMouseEvent<SVGSVGElement>) => {
      // Drawn by dragging: its press and release are the plan's own.
      if (isFreehandFenceActive) return true

      // Slab / zone polygon build — local draft state + grid emit.
      // Must run BEFORE the `isFloorplanGridInteractionActive` catch-all
      // (since slab is registry-driven, the catch-all would otherwise
      // swallow the click and skip local draft state updates — leaving
      // the 2D draft polygon invisible while the 3D tool builds fine).
      if (isPolygonBuildActive) {
        const angleSnap = activePolygonDraftPoints.length > 0 && isAngleSnapActive()
        const fallbackPoint = snapPolygonDraftPoint({
          point: planPoint,
          start: activePolygonDraftPoints[activePolygonDraftPoints.length - 1],
          angleSnap,
        })
        // Zone shares the slab surface snap (wall corners / midpoints /
        // crossings + alignment) — it's the same polygon-on-a-level draw.
        const snappedPoint = resolveSlabPlanPointSnap({
          rawPoint: planPoint,
          fallbackPoint,
          levelId,
          align: !angleSnap,
        }).point

        handleZonePlacementPoint(snappedPoint)
        return true
      }

      // Generic catch-all — registry-driven tool whose kind has no
      // local floor-plan draft handler (column / spawn / shelf / etc.).
      // The tool's `grid:click` subscriber owns the placement.
      if (isFloorplanGridInteractionActive) {
        const eventPoint = resolveGenericFloorplanGridEventPoint({
          point: planPoint,
          registryToolOwnsSnapping,
          snap: getSnappedFloorplanPoint,
        })
        emitFloorplanGridEvent('click', eventPoint, event)
        setCursorPoint(eventPoint)
        return true
      }

      return false
    },
    [
      activePolygonDraftPoints,
      emitFloorplanGridEvent,

      getSnappedFloorplanPoint,

      handleZonePlacementPoint,

      isFreehandFenceActive,
      isFloorplanGridInteractionActive,

      isPolygonBuildActive,
      levelId,
      registryToolOwnsSnapping,
      setCursorPoint,
      snapPolygonDraftPoint,
    ],
  )

  return {
    handleBackgroundPlacementClick,
  }
}
