'use client'

import {
  collectAlignmentAnchors,
  emitter,
  type GridEvent,
  type RobotNode as RobotNodeType,
  resolveSupportSlabPatch,
  useScene,
} from '@pascal-app/core'
import {
  isAlignmentGuideActive,
  isGridSnapActive,
  isMagneticSnapActive,
  isTypingTarget,
  movementSfxStepKey,
  selectPlacedNode,
  triggerSFX,
  useAlignmentGuides,
  useEditor,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import {
  getLevelLocalSnappedPosition,
  resolveAlignedFloorPlacement,
  stopPlacementCommitPropagation,
  subscribeFloorPlacementClicks,
} from '../shared/floor-placement'
import { robotToPlace, subscribeRobotToPlace } from './host'
import { RobotNode } from './schema'

type Vec3 = [number, number, number]
const ROTATION_STEP = Math.PI / 4

/**
 * Placing a robot by hand, shared by the 3D tool and the plan's: the grid events aim (nothing is
 * written), R / T turn it, a click places the chosen robot (the default one unless a host's
 * catalog chose another) standing on the floor, its root link as high as its catalog says it
 * stands (its height is edited in the inspector), in one undo step and selects it. `owns` says whether this view takes the input,
 * so the 3D tool and the plan's never both place. `onAim` follows the aimed pose (the 3D ghost);
 * the plan draws the placement preview the hook publishes.
 */
export function useRobotPlacement({
  owns,
  onAim,
}: {
  owns: () => boolean
  onAim?: (pose: { position: Vec3; rotation: number } | null) => void
}): RobotNodeType {
  const activeLevelId = useViewer((state) => state.selection.levelId)
  // The robot a host's catalog chose, or the default one.
  const chosen = useSyncExternalStore(subscribeRobotToPlace, robotToPlace, robotToPlace)
  // Where the click puts its root link: on the floor, or as high as it stands.
  const height = chosen?.height ?? 0
  const authored = useMemo(() => {
    const { height: _height, ...fields } = chosen ?? {}
    return fields
  }, [chosen])
  const preview = useMemo(() => RobotNode.parse({ ...authored }), [authored])
  const aim = useRef(onAim)
  aim.current = onAim

  useEffect(() => {
    if (!activeLevelId) return
    let rotation = 0
    let cursor: Vec3 | null = null
    let previousSnap: string | null = null
    let candidates = collectAlignmentAnchors(useScene.getState().nodes, preview.id)

    const publish = () => {
      if (!cursor) return
      usePlacementPreview.getState().set({
        ...preview,
        parentId: activeLevelId,
        position: cursor,
        rotation,
      })
      aim.current?.({ position: cursor, rotation })
    }

    const onMove = (event: GridEvent) => {
      if (!owns()) return
      const { position, guides } = resolveAlignedFloorPlacement({
        node: preview,
        rawX: event.localPosition[0],
        rawZ: event.localPosition[2],
        gridStep: useEditor.getState().gridSnapStep,
        candidates,
        showAlignment: isAlignmentGuideActive(),
        applyAlignmentSnap: isMagneticSnapActive(),
        bypassGrid: !isGridSnapActive(),
        rotationY: rotation,
      })
      useAlignmentGuides.getState().set(guides)
      cursor = [position[0], height, position[2]]
      publish()
      const snap = movementSfxStepKey({
        coords: [position[0], position[2]],
        gridSnapActive: isGridSnapActive(),
        gridStep: useEditor.getState().gridSnapStep,
      })
      if (snap !== previousSnap) {
        triggerSFX('sfx:grid-snap')
        previousSnap = snap
      }
    }

    const stopClicks = subscribeFloorPlacementClicks((event) => {
      if (!owns()) return
      stopPlacementCommitPropagation(event)
      let position = cursor
      if (!position) {
        const [x, , z] = getLevelLocalSnappedPosition(
          activeLevelId,
          event,
          useEditor.getState().gridSnapStep,
          !isGridSnapActive(),
        )
        position = [x, height, z]
      }
      const placed = RobotNode.parse({ ...authored, parentId: activeLevelId, position, rotation })
      const robot = RobotNode.parse({
        ...placed,
        ...resolveSupportSlabPatch(placed, useScene.getState().nodes),
      })
      useScene.getState().createNode(robot, activeLevelId)
      selectPlacedNode(robot.id)
      triggerSFX('sfx:item-place')
      candidates = collectAlignmentAnchors(useScene.getState().nodes, preview.id)
      cursor = null
      aim.current?.(null)
      useAlignmentGuides.getState().clear()
      usePlacementPreview.getState().clear()
      useEditor.getState().setTool(null)
      useEditor.getState().setMode('select')
    })

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !owns() ||
        event.repeat ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isTypingTarget(event.target)
      )
        return
      const key = event.key.toLowerCase()
      if (key !== 'r' && key !== 't') return
      event.preventDefault()
      event.stopPropagation()
      rotation += key === 'r' ? ROTATION_STEP : -ROTATION_STEP
      publish()
      triggerSFX('sfx:item-rotate')
    }

    emitter.on('grid:move', onMove)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      emitter.off('grid:move', onMove)
      stopClicks()
      window.removeEventListener('keydown', onKeyDown, true)
      useAlignmentGuides.getState().clear()
      usePlacementPreview.getState().clear()
    }
  }, [activeLevelId, authored, height, owns, preview])

  return preview
}
