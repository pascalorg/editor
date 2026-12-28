'use client'

import {
  type AnyNodeId,
  type FloorplanGeometry,
  type FloorplanPalette,
  formatLinearMeasurement,
  groupParticipants,
  TUNING,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { FloorplanDimensionRenderer } from '@pascal-app/viewer/ui'
import { memo, type PointerEvent as ReactPointerEvent, useEffect, useMemo, useState } from 'react'
import { GROUP_MOVE_DRAG_LABEL, GROUP_ROTATE_DRAG_LABEL } from '../../lib/contextual-help'
import { clientToPlan } from '../../lib/floorplan/plan-coords'
import type { PressEvent } from '../../lib/press'
import { useRoomHandleDrag } from '../../lib/room-handle-drag'
import useEditor, { isAngleSnapActive } from '../../store/use-editor'
import useFloorplanMode from '../../store/use-floorplan-mode'
import { useGroupDrag } from '../../store/use-group-drag'
import { useMovingNode } from '../../store/use-interaction-scope'
import { VIEW_2D } from '../../store/view-layout'
import { beginGroupSession, holdGroup } from '../editor/group-session'
import { computeGroupPlanBox } from '../editor/group-transform-shared'
import { useMeshSettleEpoch } from '../editor/use-mesh-settle-epoch'
import { useFloorplanSceneRotation } from './floorplan-render-context'

type Press = PressEvent & { clientX: number; clientY: number }

/**
 * Dragging any selected member of a multi-selection on the plan carries the whole selection.
 * Returns false (attaching nothing) unless the node is one that can be carried: a selected door
 * or window rides its wall and is dragged alone.
 *
 * `immediate` takes it up on the press (the move handle's dot); otherwise a press let go before
 * it travels is a click, `onClickFallthrough`.
 */
export function startFloorplanGroupMove(
  nodeId: AnyNodeId,
  press: Press,
  opts: { immediate?: boolean; onClickFallthrough?: () => void } = {},
): boolean {
  const { selectedIds, levelId } = useViewer.getState().selection
  if (selectedIds.length < 2 || !selectedIds.includes(nodeId)) return false
  if (!groupParticipants(selectedIds, levelId, useScene.getState().nodes).includes(nodeId))
    return false
  const from = clientToPlan(press.clientX, press.clientY)
  if (!from) return false
  return holdGroup({
    press,
    view: VIEW_2D,
    immediate: opts.immediate,
    onClick: opts.onClickFallthrough,
    begin: (onEnd) =>
      beginGroupSession({
        ids: groupParticipants(selectedIds, levelId, useScene.getState().nodes),
        levelId,
        nodeId,
        label: GROUP_MOVE_DRAG_LABEL,
        onEnd,
      }),
    follow: (session, event) => {
      const to = clientToPlan(event.clientX, event.clientY)
      if (to) session.carry([to[0] - from[0], to[1] - from[1]], [to[0], to[1]])
    },
  })
}

/** The turn from one bearing to another, the short way round, in steps while angles snap. */
export function turnBetween(from: number, to: number, snaps = isAngleSnapActive()): number {
  const turn = Math.atan2(Math.sin(to - from), Math.cos(to - from))
  return snaps ? Math.round(turn / TUNING.turn.step) * TUNING.turn.step : turn
}

/** Turning a group on the plan by a corner of its dashed box, about the middle of that box. */
export function startFloorplanGroupRotate(press: Press): boolean {
  const { selectedIds, levelId } = useViewer.getState().selection
  if (selectedIds.length < 2) return false
  const ids = groupParticipants(selectedIds, levelId, useScene.getState().nodes)
  const from = clientToPlan(press.clientX, press.clientY)
  if (!ids.length || !from) return false
  return holdGroup({
    press,
    view: VIEW_2D,
    immediate: true,
    keepsRefused: false,
    begin: (onEnd) => beginGroupSession({ ids, levelId, label: GROUP_ROTATE_DRAG_LABEL, onEnd }),
    follow: (session, event) => {
      const to = clientToPlan(event.clientX, event.clientY)
      if (!to) return
      const [x, z] = session.pivot
      const bearing = (point: readonly [number, number]) => Math.atan2(point[1] - z, point[0] - x)
      session.turnTo(turnBetween(bearing(from), bearing(to)), [to[0], to[1]])
    },
  })
}

const GROUP_BOX_CURSOR_STYLE = { cursor: 'move' } as const
// Curved-arrow rotate cursor (no native CSS equivalent) — black glyph with a
// white halo so it reads on light and dark plans; falls back to `grab`.
const ROTATE_CURSOR_SVG = encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><g fill="none" stroke="#fff" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></g><g fill="none" stroke="#000" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></g></svg>',
)
const GROUP_BOX_ROTATE_CURSOR_STYLE = {
  cursor: `url("data:image/svg+xml,${ROTATE_CURSOR_SVG}") 11 11, grab`,
} as const

/**
 * Dashed bounding box around the current multi-selection's transformable
 * participants — what a group drag carries (connected walls outside the
 * selection stretch at their shared ends to stay joined) — and IS the group's
 * drag handle: press anywhere
 * inside it to slide the group, click to pick it up. Holding a selection
 * modifier (Cmd/Ctrl/Shift) lets pointer events pass through so members under
 * the box can still be toggled in and out. Rides the live drag delta so it
 * tracks the group mid-gesture. Mounted inside the floor-plan scene `<g>`, so
 * plan coords render directly.
 */
export const FloorplanGroupSelectionBox = memo(function FloorplanGroupSelectionBox({
  palette,
  unitsPerPixel,
  onPointerDown,
  onRotatePointerDown,
}: {
  palette: FloorplanPalette | undefined
  unitsPerPixel: number
  onPointerDown?: (event: ReactPointerEvent<SVGGElement>) => void
  onRotatePointerDown?: (event: ReactPointerEvent<SVGGElement>) => void
}) {
  const selectedIds = useViewer((s) => s.selection.selectedIds)
  const levelId = useViewer((s) => s.selection.levelId)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const nodes = useScene((s) => s.nodes)
  const delta = useGroupDrag((s) => s.delta)
  const liveRotation = useGroupDrag((s) => s.rotation)
  const movingNode = useMovingNode()
  // Pushed walls don't move as one box: the room widths they show take its place.
  const wallPush = useRoomHandleDrag((s) => s.drag?.kind === 'wall-group-push')
  const mode = useEditor((s) => s.mode)
  const floorplanMode = useFloorplanMode((s) => s.mode)
  const sceneRotationDeg = useFloorplanSceneRotation()

  // While a selection modifier is held the box steps aside so clicks reach
  // the entries underneath (toggle membership) instead of starting a drag.
  const [modifierHeld, setModifierHeld] = useState(false)
  useEffect(() => {
    const update = (e: KeyboardEvent) => setModifierHeld(e.metaKey || e.ctrlKey || e.shiftKey)
    const clear = () => setModifierHeld(false)
    window.addEventListener('keydown', update)
    window.addEventListener('keyup', update)
    window.addEventListener('blur', clear)
    return () => {
      window.removeEventListener('keydown', update)
      window.removeEventListener('keyup', update)
      window.removeEventListener('blur', clear)
    }
  }, [])

  // `meshEpoch` re-runs the measurement once the meshes settle after a scene
  // change (undo/redo included) — `computeGroupPlanBox` reads mesh bounds,
  // which lag the `nodes` commit by a frame or two.
  const meshEpoch = useMeshSettleEpoch(nodes)
  const box = useMemo(() => {
    void meshEpoch
    if (selectedIds.length < 2 || !levelId) return null
    const participantIds = groupParticipants(selectedIds, levelId, nodes)
    if (participantIds.length === 0) return null
    const plan = computeGroupPlanBox(participantIds, levelId)
    if (!plan) return null
    return {
      x: plan.minX,
      z: plan.minZ,
      width: plan.maxX - plan.minX,
      depth: plan.maxZ - plan.minZ,
    }
  }, [selectedIds, levelId, nodes, meshEpoch])

  if (!box || movingNode || wallPush || mode === 'delete') return null

  const pad = 6 * unitsPerPixel
  const stroke = palette?.selectedStroke ?? '#3b82f6'
  const interactive = !modifierHeld && !!onPointerDown
  const dimensionOffset = pad + 0.28
  const widthDimension = {
    kind: 'dimension',
    start: [box.x, box.z + box.depth],
    end: [box.x + box.width, box.z + box.depth],
    offsetNormal: [0, 1],
    offsetDistance: dimensionOffset,
    extensionOvershoot: 0.08,
    text: formatLinearMeasurement(box.width, unit, metricNotation),
    stroke,
  } satisfies Extract<FloorplanGeometry, { kind: 'dimension' }>
  const depthDimension = {
    kind: 'dimension',
    start: [box.x + box.width, box.z],
    end: [box.x + box.width, box.z + box.depth],
    offsetNormal: [1, 0],
    offsetDistance: dimensionOffset,
    extensionOvershoot: 0.08,
    text: formatLinearMeasurement(box.depth, unit, metricNotation),
    stroke,
  } satisfies Extract<FloorplanGeometry, { kind: 'dimension' }>
  // The box goes along: turned about the pivot first, then carried. SVG turns in degrees, and on
  // the y-down plan the same way round as the bearing.
  const transform =
    [
      delta && `translate(${delta[0]} ${delta[1]})`,
      liveRotation &&
        `rotate(${(liveRotation.angle * 180) / Math.PI} ${liveRotation.pivotX} ${liveRotation.pivotZ})`,
    ]
      .filter(Boolean)
      .join(' ') || undefined
  return (
    <g
      data-group-selection-box
      onPointerDown={interactive ? onPointerDown : undefined}
      pointerEvents={interactive ? 'auto' : 'none'}
      style={interactive ? GROUP_BOX_CURSOR_STYLE : undefined}
      transform={transform}
    >
      <rect
        fill="transparent"
        height={box.depth + 2 * pad}
        stroke={stroke}
        strokeDasharray={`${4 * unitsPerPixel} ${3 * unitsPerPixel}`}
        strokeWidth={1.2 * unitsPerPixel}
        width={box.width + 2 * pad}
        x={box.x - pad}
        y={box.z - pad}
      />
      {floorplanMode === 'default' ? (
        <g pointerEvents="none">
          <FloorplanDimensionRenderer
            geometry={widthDimension}
            sceneRotationDeg={sceneRotationDeg}
          />
          <FloorplanDimensionRenderer
            geometry={depthDimension}
            sceneRotationDeg={sceneRotationDeg}
          />
        </g>
      ) : null}
      {/* Corner rotate handles — the 2D counterpart of the 3D rotate gizmo:
          drag a corner to spin the group (15° steps, Shift = free). */}
      {interactive && onRotatePointerDown
        ? (
            [
              [box.x - pad, box.z - pad],
              [box.x + box.width + pad, box.z - pad],
              [box.x + box.width + pad, box.z + box.depth + pad],
              [box.x - pad, box.z + box.depth + pad],
            ] as Array<[number, number]>
          ).map(([cx, cz], index) => (
            <g
              data-group-rotate-handle
              key={`corner-${index}`}
              onPointerDown={(event) => {
                event.stopPropagation()
                onRotatePointerDown(event)
              }}
              style={GROUP_BOX_ROTATE_CURSOR_STYLE}
            >
              <circle cx={cx} cy={cz} fill="transparent" r={8 * unitsPerPixel} />
              <circle
                cx={cx}
                cy={cz}
                fill="#ffffff"
                r={3.2 * unitsPerPixel}
                stroke={stroke}
                strokeWidth={1.2 * unitsPerPixel}
              />
            </g>
          ))
        : null}
    </g>
  )
})
