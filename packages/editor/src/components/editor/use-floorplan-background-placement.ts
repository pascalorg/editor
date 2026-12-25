'use client'

import { type FenceNode, getPlanPointDistance, type WallNode } from '@pascal-app/core'
import { type MouseEvent as ReactMouseEvent, useCallback } from 'react'
import { alignFloorplanDraftPoint } from '../../lib/floorplan'
import { resolveGenericFloorplanGridEventPoint } from '../../lib/floorplan-grid-event-point'
import { snapRegisteredDraftPoint } from '../../lib/registered-draft-snap'
import { resolveSlabPlanPointSnap } from '../../lib/slab-plan-snap'
import useEditor, { isAngleSnapActive, isMagneticSnapActive } from '../../store/use-editor'
import useSegmentDraftChain from '../../store/use-segment-draft-chain'
import { getSegmentGridStep, type WallPlanPoint } from '../tools/wall/wall-drafting'

type UseFloorplanBackgroundPlacementArgs = {
  activePolygonDraftPoints: WallPlanPoint[]
  clearFencePlacementDraft: () => void
  emitFloorplanGridEvent: (
    type: 'click' | 'double-click' | 'move',
    planPoint: WallPlanPoint,
    event: ReactMouseEvent<SVGSVGElement>,
  ) => void
  fenceDraftStart: WallPlanPoint | null
  fences: FenceNode[]
  getSnappedFloorplanPoint: (point: WallPlanPoint) => WallPlanPoint
  handleZonePlacementPoint: (point: WallPlanPoint) => void

  isFenceBuildActive: boolean
  isFloorplanGridInteractionActive: boolean

  isPolygonBuildActive: boolean
  isZoneBuildActive: boolean
  levelId: string | null
  registryToolOwnsSnapping: boolean
  setCursorPoint: React.Dispatch<React.SetStateAction<WallPlanPoint | null>>
  setFenceDraftEnd: React.Dispatch<React.SetStateAction<WallPlanPoint | null>>
  setFenceDraftStart: React.Dispatch<React.SetStateAction<WallPlanPoint | null>>
  snapPolygonDraftPoint: (args: {
    point: WallPlanPoint
    start?: WallPlanPoint
    angleSnap: boolean
  }) => WallPlanPoint
  toPoint2D: (point: WallPlanPoint) => { x: number; y: number }
  walls: WallNode[]
  /**
   * Snap a building-local plan point onto the building's grid lattice at
   * `step` (the lattice the plan draws, which turns with the building).
   * Injected — used by the fence branch, which snaps at variable step.
   */
  worldGridSnap: (point: WallPlanPoint, step: number) => WallPlanPoint
}

export function useFloorplanBackgroundPlacement({
  activePolygonDraftPoints,
  clearFencePlacementDraft,
  emitFloorplanGridEvent,
  fenceDraftStart,
  fences,

  getSnappedFloorplanPoint,

  handleZonePlacementPoint,

  isFenceBuildActive,
  isFloorplanGridInteractionActive,

  isPolygonBuildActive,
  isZoneBuildActive,
  levelId,
  registryToolOwnsSnapping,
  setCursorPoint,
  setFenceDraftEnd,
  setFenceDraftStart,
  snapPolygonDraftPoint,
  toPoint2D,
  walls,
  worldGridSnap,
}: UseFloorplanBackgroundPlacementArgs) {
  const handleBackgroundPlacementClick = useCallback(
    (planPoint: WallPlanPoint, event: ReactMouseEvent<SVGSVGElement>) => {
      const fenceMode = useEditor.getState().getContinuation('fence')
      if (isFenceBuildActive && (fenceMode === 'curved' || fenceMode === 'freehand')) {
        clearFencePlacementDraft()
        if (fenceMode === 'curved') emitFloorplanGridEvent('click', planPoint, event)
        return true
      }

      if (isFenceBuildActive) {
        // Fence draft: mode-driven (matches the chip), same as the move
        // preview. `grid` snaps to the building's grid lattice (the `gridSnap`
        // callback), `angles` locks 15° rays from the start, `lines`
        // pulls onto walls / fences / alignment, `off` is free.
        const fenceStep = getSegmentGridStep()
        const fenceAngleSnap = fenceDraftStart !== null && isAngleSnapActive()
        const fenceSnapped = snapRegisteredDraftPoint(
          'fence',
          {
            point: planPoint,
            walls,
            fences,
            start: fenceDraftStart ?? undefined,
            angleSnap: fenceAngleSnap,
            magnetic: isMagneticSnapActive(),
            gridSnap: (p: [number, number]) => worldGridSnap(p, fenceStep),
          },
          planPoint,
        )
        const fenceGridBase = worldGridSnap(planPoint, fenceStep)
        const fenceLocked =
          event.altKey ||
          fenceSnapped[0] !== fenceGridBase[0] ||
          fenceSnapped[1] !== fenceGridBase[1]
        const snappedPoint = fenceLocked
          ? fenceSnapped
          : alignFloorplanDraftPoint(fenceSnapped, {
              applySnap: isMagneticSnapActive() && !fenceAngleSnap,
            })

        emitFloorplanGridEvent('click', snappedPoint, event)
        setCursorPoint(snappedPoint)

        // Double-click finishes the chain. The emit above already made the
        // 3D fence tool stopDrafting (its detail >= 2 guard), so close the
        // 2D draft too — leaving it open desyncs the two views.
        if (fenceDraftStart && event.detail >= 2) {
          clearFencePlacementDraft()
          return true
        }

        if (!fenceDraftStart) {
          setFenceDraftStart(snappedPoint)
          setFenceDraftEnd(snappedPoint)
        } else if (
          getPlanPointDistance(toPoint2D(fenceDraftStart), toPoint2D(snappedPoint)) >= 0.01
        ) {
          // Single mode commits one segment per click: the same emit above
          // already made the 3D fence tool stopDrafting, so close the 2D
          // draft too instead of chaining.
          if (useEditor.getState().getContinuation('fence') === 'single') {
            clearFencePlacementDraft()
            setCursorPoint(snappedPoint)
            return true
          }
          // The 3D fence tool owns creation and keeps chaining from the
          // committed fence's resolved end — chain the 2D draft from the
          // same published point so both views draft the next segment
          // from the same start.
          const nextStart = useSegmentDraftChain.getState().fence ?? snappedPoint
          setFenceDraftStart(nextStart)
          setFenceDraftEnd(nextStart)
        } else {
          setFenceDraftEnd(snappedPoint)
        }
        return true
      }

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
      clearFencePlacementDraft,
      emitFloorplanGridEvent,
      fenceDraftStart,
      fences,

      getSnappedFloorplanPoint,

      handleZonePlacementPoint,

      isFenceBuildActive,
      isFloorplanGridInteractionActive,

      isPolygonBuildActive,
      levelId,
      registryToolOwnsSnapping,
      setCursorPoint,
      setFenceDraftEnd,
      setFenceDraftStart,
      snapPolygonDraftPoint,
      toPoint2D,
      walls,
      worldGridSnap,
    ],
  )

  return {
    handleBackgroundPlacementClick,
  }
}
