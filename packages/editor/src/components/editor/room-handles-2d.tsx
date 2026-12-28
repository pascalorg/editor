'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type FloorplanGeometry,
  formatLinearMeasurement,
  nodeRegistry,
  type Point,
  roomDrawnFloor,
  TUNING,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import { MEASUREMENT_FLOORPLAN_COLOR, useViewer } from '@pascal-app/viewer'
import { FloorplanGeometryRenderer } from '@pascal-app/viewer/ui'
import { Minus, Plus } from 'lucide-react'
import { type PointerEvent as ReactPointerEvent, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useRoomRecords, useSelectedRoom } from '../../hooks/use-selected-room'
import { getFloorplanNodeExtension } from '../../lib/floorplan/floorplan-extension'
import {
  commitRoomFloorElevation,
  roomRelativeFloorHeight,
  stepRoomFloorElevation,
} from '../../lib/room-construction-commands'
import {
  type MezzanineEdgeHandle,
  mezzanineEdgeHandles,
  type RoomHandleDrag,
  roomPushHandles,
  runFloorplanMezzanineEdge,
  runFloorplanRoomPush,
  useRoomHandleDrag,
  type WallPushHandle,
} from '../../lib/room-handle-drag'
import {
  mergeSelectionDimensions,
  type OwnedSelectionDimension,
  type RoomDimension,
} from '../../lib/room-push-dimensions'
import useEditor from '../../store/use-editor'
import useFloorplanAnnotationVisibility from '../../store/use-floorplan-annotation-visibility'
import useInteractionScope from '../../store/use-interaction-scope'
import { useFloorplanRender } from '../editor-2d/floorplan-render-context'
import { suppressBoxSelectForPointer } from '../tools/select/box-select-state'
import { ActionMenuButton } from './action-menu-button'
import { formatMeasurement } from './measurement-pill'
import { PlanSaidLabel } from './said-label'

/**
 * The selected room while its controls may show: select mode, nothing in
 * progress, no element drilled into, the scene editable.
 */
export function useRoomControls() {
  const room = useSelectedRoom()
  const enabled = useEditor((s) => s.phase !== 'site' && s.mode === 'select')
  const idle = useInteractionScope((s) => s.scope.kind === 'idle')
  const readOnly = useScene((s) => s.readOnly)
  const sole = useViewer((s) => s.selection.selectedIds.length === 0)
  return enabled && idle && sole && !readOnly ? room : null
}

function signed(text: string, value: number) {
  return `${value > 0.0005 ? '+' : value < -0.0005 ? '−' : ''}${text}`
}

/**
 * The plan has no vertical drag: the room pill carries the floor's height
 * above the floor it is measured from, in 5 cm steps, shown even at 0 — the
 * 3D elevation handle's clamp and commit, one undo step a click.
 */
export function RoomFloorHeightStepper({ zoneId }: { zoneId: string }) {
  const nodes = useScene((s) => s.nodes)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  // A drawn-slab floor's height is the slab's: the room has no height to step.
  if (roomDrawnFloor(nodes, zoneId)) return null
  const height = roomRelativeFloorHeight(nodes, zoneId)
  const down = stepRoomFloorElevation(nodes, zoneId, -TUNING.grid.roomHeight)
  const up = stepRoomFloorElevation(nodes, zoneId, TUNING.grid.roomHeight)
  const step = (next: number | null) => (event: { stopPropagation: () => void }) => {
    event.stopPropagation()
    if (next !== null)
      commitRoomFloorElevation(zoneId, next, (meters) =>
        formatLinearMeasurement(meters, unit, metricNotation),
      )
  }
  return (
    <div
      className="pointer-events-auto flex items-center gap-1 rounded-lg border border-border bg-background/95 py-1 pr-1 pl-3 shadow-xl backdrop-blur-md"
      data-room-floor-height
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
    >
      <span className="mr-1 text-muted-foreground text-xs">Floor height</span>
      <ActionMenuButton
        disabled={down === null}
        disabledReason="The floor can't go lower here"
        label="Lower the floor"
        onClick={step(down)}
      >
        <Minus className="h-4 w-4" />
      </ActionMenuButton>
      <span
        className="min-w-14 text-center font-medium text-foreground text-xs tabular-nums"
        data-room-floor-height-value
      >
        {signed(formatMeasurement(Math.abs(height), unit, metricNotation), height)}
      </span>
      <ActionMenuButton
        disabled={up === null}
        disabledReason="The floor can't go higher here"
        label="Raise the floor"
        onClick={step(up)}
      >
        <Plus className="h-4 w-4" />
      </ActionMenuButton>
    </div>
  )
}

// The plan's push arrow: the wall arrows' shape and indigo, in plan metres.
const SHAFT = 0.1
const HEAD = 0.12
const SHAFT_HALF = 0.04
const HEAD_HALF = 0.1
const INSET = 0.03
const ARROW_PATH = `M ${INSET},${-SHAFT_HALF} L ${INSET + SHAFT},${-SHAFT_HALF} L ${INSET + SHAFT},${-HEAD_HALF} L ${INSET + SHAFT + HEAD},0 L ${INSET + SHAFT},${HEAD_HALF} L ${INSET + SHAFT},${SHAFT_HALF} L ${INSET},${SHAFT_HALF} Z`
const ARROW_FILL = '#8381ed'
const ARROW_HOVER_FILL = '#a5b4fc'

function PlanArrow({
  position,
  outward,
  kind,
  onPointerDown,
}: {
  position: Point
  outward: Point
  kind: 'room-push' | 'mezzanine-edge'
  onPointerDown: (event: ReactPointerEvent<SVGPathElement>) => void
}) {
  const [hover, setHover] = useState(false)
  const angle = (Math.atan2(outward[1], outward[0]) * 180) / Math.PI
  return (
    <g
      data-room-arrow={kind}
      onClick={(event) => event.stopPropagation()}
      transform={`translate(${position[0]} ${position[1]}) rotate(${angle})`}
    >
      <path d={ARROW_PATH} fill={hover ? ARROW_HOVER_FILL : ARROW_FILL} pointerEvents="none" />
      <path
        d={ARROW_PATH}
        fill="transparent"
        onPointerDown={onPointerDown}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
        pointerEvents="fill"
        style={{ cursor: 'grab' }}
      />
    </g>
  )
}

function startArrow(event: ReactPointerEvent<SVGPathElement>, run: () => unknown) {
  if (event.button !== 0) return
  event.preventDefault()
  event.stopPropagation()
  suppressBoxSelectForPointer(event)
  run()
}

/**
 * The selected room's arrows on the plan: one push/pull chevron per boundary
 * wall span (on the far face, along the normal the handle supplies), one per
 * straight edge of invisible walls and, for a mezzanine, one per plate edge.
 * Mounted after every node's handles so a wall outline never takes the press.
 * The drags are the 3D arrows' own.
 */
export function RoomHandles2D({ levelId }: { levelId: string | null }) {
  const room = useRoomControls()
  const nodes = useScene((s) => s.nodes)
  const onLevel = !!room && room.key.levelId === levelId
  const handles = useMemo(
    () => (onLevel && room ? roomPushHandles(nodes, room.spans) : []),
    [nodes, onLevel, room],
  )
  const edges = useMemo(
    () => (onLevel && room?.mezzanine ? mezzanineEdgeHandles(nodes, room.zoneId) : []),
    [nodes, onLevel, room],
  )
  if (!(onLevel && room)) return null
  const push = (handle: WallPushHandle) => (event: ReactPointerEvent<SVGPathElement>) =>
    startArrow(event, () =>
      runFloorplanRoomPush({
        handle,
        levelId: room.key.levelId,
        zoneId: room.zoneId,
        press: event,
      }),
    )
  const edge = (handle: MezzanineEdgeHandle) => (event: ReactPointerEvent<SVGPathElement>) =>
    startArrow(event, () =>
      runFloorplanMezzanineEdge({
        handle,
        levelId: room.key.levelId,
        zoneId: room.zoneId,
        press: event,
      }),
    )
  return (
    <g data-room-handles-2d>
      {handles.map((handle) => (
        <PlanArrow
          key={handle.key}
          kind="room-push"
          onPointerDown={push(handle)}
          outward={handle.outward}
          position={handle.position}
        />
      ))}
      {edges.map((handle) => (
        <PlanArrow
          key={handle.key}
          kind="mezzanine-edge"
          onPointerDown={edge(handle)}
          outward={handle.outward}
          position={handle.position}
        />
      ))}
    </g>
  )
}

const READOUT_HEIGHT_PX = 24
const READOUT_CHAR_PX = 6.6
const READOUT_PAD_PX = 12

/** A drag's readout on the plan, upright and screen-sized, at `at`: its measure, or what it says. */
function PlanReadout({
  at,
  text,
  message,
  refused,
}: {
  at: Point
  text: string
  message?: string
  refused: boolean
}) {
  const context = useFloorplanRender()
  const upp = context?.unitsPerPixel ?? 0.01
  const width = text.length * READOUT_CHAR_PX + READOUT_PAD_PX * 2
  return (
    <g
      data-room-drag-readout
      pointerEvents="none"
      transform={`translate(${at[0]} ${at[1]}) rotate(${-(context?.sceneRotationDeg ?? 0)}) scale(${upp})`}
    >
      {message ? (
        <PlanSaidLabel refused={refused} y={-14}>
          {message}
        </PlanSaidLabel>
      ) : (
        <>
          <rect
            height={READOUT_HEIGHT_PX}
            rx={READOUT_HEIGHT_PX / 2}
            style={{ fill: 'var(--background)', fillOpacity: 0.92, stroke: 'var(--border)' }}
            width={width}
            x={-width / 2}
            y={-READOUT_HEIGHT_PX - 14}
          />
          <text
            dominantBaseline="central"
            fontSize={12}
            fontWeight={500}
            style={{ fill: 'var(--foreground)' }}
            textAnchor="middle"
            y={-READOUT_HEIGHT_PX / 2 - 14}
          >
            {text}
          </text>
        </>
      )}
    </g>
  )
}

/**
 * A push's live room widths on the plan, drawn as the measurement tool draws a
 * distance: indigo line, end dots, outlined label along the line.
 */
function PlanRoomDimensions({ dimensions }: { dimensions: RoomDimension[] }) {
  const context = useFloorplanRender()
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const geometry = useMemo<FloorplanGeometry>(
    () => ({
      kind: 'group',
      children: dimensions.flatMap(({ from, to, distance }): FloorplanGeometry[] => [
        {
          kind: 'line',
          x1: from[0],
          y1: from[1],
          x2: to[0],
          y2: to[1],
          stroke: MEASUREMENT_FLOORPLAN_COLOR,
          strokeWidth: 2,
          strokeLinecap: 'round',
          vectorEffect: 'non-scaling-stroke',
        },
        ...[from, to].map(
          ([cx, cy]): FloorplanGeometry => ({
            kind: 'circle',
            cx,
            cy,
            r: 0.045,
            fill: MEASUREMENT_FLOORPLAN_COLOR,
          }),
        ),
        {
          kind: 'dimension-label',
          appearance: 'outlined',
          cx: (from[0] + to[0]) / 2,
          cy: (from[1] + to[1]) / 2,
          text: formatLinearMeasurement(distance, unit, metricNotation),
          angle: Math.atan2(to[1] - from[1], to[0] - from[0]),
          offsetPx: 14,
        },
      ]),
    }),
    [dimensions, unit, metricNotation],
  )
  if (!dimensions.length) return null
  return (
    <g data-room-dimensions-2d>
      <FloorplanGeometryRenderer
        geometry={geometry}
        pointerEventsOverride="none"
        sceneRotationDeg={context?.sceneRotationDeg ?? 0}
        screenUnitsPerPixel={context?.unitsPerPixel}
      />
    </g>
  )
}

type PlanDrag = Extract<RoomHandleDrag, { kind: 'push' | 'mezzanine-edge' }>

/**
 * The room drag in flight on the plan: the signed distance or the refusal at
 * the arrow's new spot, and a mezzanine's outline as the push would leave it —
 * the plan twin of `RoomHandleDragPreview3D` (the pushed walls and floors
 * themselves draw from the live overrides and the wall ghosts).
 */
export function RoomHandleDragPreview2D({ levelId }: { levelId: string | null }) {
  const drag = useRoomHandleDrag((s) => s.drag)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  if (!drag || drag.levelId !== levelId || drag.kind === 'elevation') return null
  if (drag.kind === 'wall-group-push')
    return (
      <g data-room-drag-preview-2d pointerEvents="none">
        <PlanRoomDimensions dimensions={drag.dimensions} />
      </g>
    )
  const plan = drag as PlanDrag
  const at: Point = [
    plan.anchor[0] + plan.outward[0] * plan.distance,
    plan.anchor[1] + plan.outward[1] * plan.distance,
  ]
  const text = signed(
    formatMeasurement(Math.abs(plan.distance), unit, metricNotation),
    plan.distance,
  )
  return (
    <g data-room-drag-preview-2d pointerEvents="none">
      {plan.kind === 'mezzanine-edge' && plan.outline.length >= 3 && (
        <polygon
          fill={plan.message ? '#ef4444' : ARROW_FILL}
          fillOpacity={0.2}
          points={plan.outline.map(([x, z]) => `${x},${z}`).join(' ')}
          stroke={plan.message ? '#ef4444' : ARROW_FILL}
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      )}
      <PlanRoomDimensions dimensions={plan.dimensions} />
      <PlanReadout
        at={at}
        message={plan.message}
        refused={plan.kind === 'push' ? !!plan.refused : !!plan.message}
        text={text}
      />
    </g>
  )
}

function selectionDimensionsOf(node: AnyNode | undefined) {
  return node
    ? getFloorplanNodeExtension(nodeRegistry.forNode(node))?.selectionDimensions
    : undefined
}

const NO_NODES: readonly AnyNode[] = []

/**
 * The selected nodes that show their temporary dimensions now: Select mode,
 * nothing in progress, Display → Dimensions on, kinds with `selectionDimensions`
 * only (a wall among other selected things still shows its own), on the first
 * one's level. A new array only when one of them changes.
 */
export function useSelectionDimensionNodes(): readonly AnyNode[] {
  const selectedIds = useViewer((s) => s.selection.selectedIds)
  const enabled = useEditor((s) => s.mode === 'select')
  const idle = useInteractionScope((s) => s.scope.kind === 'idle')
  const dragging = useRoomHandleDrag((s) => s.drag !== null)
  const shown = useFloorplanAnnotationVisibility((s) => s.showDimensions)
  const active = enabled && idle && !dragging && shown
  return useSceneNodeSelector(
    useShallow((nodes) => {
      if (!active) return NO_NODES
      const found: AnyNode[] = []
      for (const id of selectedIds) {
        const node = nodes[id as AnyNodeId]
        if (!node || !selectionDimensionsOf(node)) continue
        if (found.length && node.parentId !== found[0]!.parentId) continue
        found.push(node)
      }
      return found
    }),
  )
}

/**
 * The selected nodes' temporary dimensions (`useSelectionDimensionNodes`),
 * from each kind's `selectionDimensions` (a wall: the room widths its push
 * shows and, for an exterior wall, the outside size, as Display → Measure
 * walls asks). Several selected walls show each one's, a room two of them
 * bound measured once. Shared by the plan and the 3D view; typing into one
 * drives the node it runs from. Recomputed only when a measured node or its
 * level's rooms change (the room index keeps its records while unrelated
 * nodes edit).
 */
export function useSelectedWallDimensions(): {
  levelId: string
  dimensions: readonly OwnedSelectionDimension[]
} | null {
  const measured = useSelectionDimensionNodes()
  const faces = useFloorplanAnnotationVisibility((s) => s.wallDimensionFaces)
  const levelId = measured[0]?.parentId ?? null
  const rooms = useRoomRecords(levelId)
  return useMemo(() => {
    // `rooms` is the invalidation key: it changes when the level's room
    // topology, slabs, ceilings or zones do.
    if (!levelId || !rooms) return null
    const nodes = useScene.getState().nodes
    const dimensions = mergeSelectionDimensions(
      measured.map((node) => ({
        ownerId: node.id,
        dimensions: selectionDimensionsOf(node)?.({ node, nodes, faces }) ?? [],
      })),
    )
    return dimensions.length ? { levelId, dimensions } : null
  }, [faces, levelId, measured, rooms])
}

/**
 * The selected walls' temporary dimensions on the plan, drawn as the push
 * drag draws its room widths (indigo line, end dots). Each is a `dimension`
 * owned by the wall it runs from, so a click on its value opens the plan's
 * type-a-value box (`FloorplanDimensionEditOverlay`) and the typed size slides
 * that wall.
 */
export function SelectedWallDimensions2D({ levelId }: { levelId: string | null }) {
  const selection = useSelectedWallDimensions()
  const context = useFloorplanRender()
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const owners = useMemo(() => {
    const byOwner = new Map<string, FloorplanGeometry[]>()
    for (const { from, to, distance, ownerId } of selection?.dimensions ?? []) {
      const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1
      const geometry: FloorplanGeometry = {
        kind: 'dimension',
        start: from,
        end: to,
        offsetNormal: [-(to[1] - from[1]) / length, (to[0] - from[0]) / length],
        offsetDistance: 0,
        extensionOvershoot: 0,
        extensionStartGap: 0,
        terminator: 'dot',
        text: formatLinearMeasurement(distance, unit, metricNotation),
        stroke: MEASUREMENT_FLOORPLAN_COLOR,
      }
      const list = byOwner.get(ownerId)
      if (list) list.push(geometry)
      else byOwner.set(ownerId, [geometry])
    }
    return [...byOwner].map(([ownerId, children]) => ({
      ownerId,
      geometry: { kind: 'group', children } satisfies FloorplanGeometry,
    }))
  }, [metricNotation, selection, unit])
  if (!selection || selection.levelId !== levelId) return null
  return (
    <g
      data-selected-wall-dimensions-2d=""
      // A press on a value is the type-a-value box's, not the plan's marquee or pan.
      onPointerDown={(event) => event.stopPropagation()}
    >
      {owners.map(({ ownerId, geometry }) => (
        <g data-node-id={ownerId} key={ownerId}>
          <FloorplanGeometryRenderer
            geometry={geometry}
            pointerEventsOverride="none"
            sceneRotationDeg={context?.sceneRotationDeg ?? 0}
            screenUnitsPerPixel={context?.unitsPerPixel}
          />
        </g>
      ))}
    </g>
  )
}
