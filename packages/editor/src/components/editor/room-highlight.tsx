'use client'

import {
  type AnyNodeId,
  floorToOpen,
  isStackInput,
  nodeAt,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  type ZoneNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import {
  describeZoneOutline,
  OpenedFloorMesh,
  RoomAssemblyMesh,
  type RoomSelectionRecord,
  resolveRoomAssemblyHeights,
} from '@pascal-app/viewer/ui'
import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useHighlightedRoom } from '../../hooks/use-selected-room'
import { resolveOverlayPolicy } from '../../lib/interaction/overlay-policy'
import useEditor from '../../store/use-editor'
import useInteractionScope from '../../store/use-interaction-scope'
import { RoomControls2D, RoomControls3D } from './room-controls'
import { SelectedWallDimensions3D } from './room-handles'

/**
 * A zone reached as a zone (hovered or selected through its area or pill, not
 * as a room, or the one a chat chip points at) shows the room's outline, never
 * a tinted volume. With zones hidden, a pointed zone has nothing else to light.
 */
function useZoneOutline(pointedId: string | undefined) {
  const hoveredId = useViewer((state) => state.hoveredId)
  const selectedId = useViewer(
    (state) =>
      state.selection.zoneId ??
      (state.selection.selectedIds.length === 1 ? state.selection.selectedIds[0] : null),
  )
  const unitFocused = useViewer((state) => !!state.focusedUnitId)
  const zone = useScene((state) => {
    for (const id of [hoveredId, pointedId, selectedId]) {
      const node = nodeAt(state.nodes, id, 'zone')
      if (node) return node
    }
    return null
  })
  // While a corner of it is dragged this outline is the shape in hand.
  const live = useLiveNodeOverrides((state) =>
    zone ? (state.overrides.get(zone.id)?.polygon as ZoneNode['polygon'] | undefined) : undefined,
  )
  return useMemo(
    () =>
      zone?.parentId && !unitFocused
        ? describeZoneOutline(zone.parentId, live ? { ...zone, polygon: live } : zone)
        : null,
    [zone, live, unitFocused],
  )
}

function useRoomHighlight() {
  const room = useHighlightedRoom()
  const pointedId = useViewer((state) =>
    state.pointedIds.length === 1 ? state.pointedIds[0] : undefined,
  )
  const zoneOutline = useZoneOutline(pointedId)
  const visible = useInteractionScope(
    (state) => resolveOverlayPolicy(state.scope).conflictingControls === 'shown',
  )
  const inHand = useInteractionScope((state) =>
    state.scope.kind === 'handle-drag' ? state.scope.nodeId : null,
  )
  // No phase gate: site never hovers or keeps a room (`roomPickingEnabled`).
  const enabled = useEditor((state) => state.mode === 'select')
  if (enabled && !visible && inHand && zoneOutline?.zoneId === inHand) return zoneOutline
  // The box of a room follows its top while that is held.
  if (enabled && !visible && inHand && room?.zoneId === inHand) return room
  if (!(enabled && visible)) return null
  // A zone a chat points at shows over a kept room: it is what the person is reaching for.
  if (zoneOutline && zoneOutline.zoneId === pointedId && room?.zoneId !== pointedId)
    return zoneOutline
  return room ?? zoneOutline
}

function RoomMesh({ room }: { room: RoomSelectionRecord }) {
  const { levelId } = room.key
  const nodes = useScene((state) => state.nodes)
  // A dragged furnishing cannot change the storey stack or any room section.
  const overrides = useLiveNodeOverrides(
    useShallow(
      (state) =>
        new Map([...state.overrides].filter(([id]) => isStackInput(nodes[id as AnyNodeId]))),
    ),
  )
  const heights = useMemo(
    () => resolveRoomAssemblyHeights(room, nodes, overrides),
    [room, nodes, overrides],
  )
  // Only a top in hand opens floor that is still there.
  const held = overrides.has(room.zoneId)
  const opened = useMemo(
    () => (held && heights ? floorToOpen(nodes, heights) : []),
    [held, heights, nodes],
  )
  return (
    <>
      <RoomAssemblyMesh
        heights={heights}
        levelObject={() => sceneRegistry.nodes.get(levelId)}
        room={room}
      />
      {opened.map((floor) => (
        <OpenedFloorMesh
          key={floor.levelId}
          levelObject={() => sceneRegistry.nodes.get(floor.levelId)}
          opened={floor}
        />
      ))}
    </>
  )
}

export function RoomHighlight3D() {
  const room = useRoomHighlight()
  return (
    <>
      <RoomControls3D />
      <SelectedWallDimensions3D />
      {room ? <RoomMesh room={room} /> : null}
    </>
  )
}

export function RoomHighlight2D({ levelId }: { levelId: string | null }) {
  const room = useRoomHighlight()
  const shape = room?.geometry
  const paths = useMemo(() => {
    if (!shape) return null
    const ringPath = (ring: [number, number][]) =>
      `M ${ring.map((point) => point.join(' ')).join(' L ')} Z`
    return {
      floor: shape.clearPolygon
        .flatMap(({ outer, holes }) => [outer, ...holes])
        .map(ringPath)
        .join(' '),
      walls: shape.boundaryWallIds
        .flatMap((id) => {
          const ring = shape.context.wallFootprints.get(id)
          return ring ? [ringPath(ring)] : []
        })
        .join(' '),
    }
  }, [shape])
  return (
    <>
      <RoomControls2D levelId={levelId} />
      {room && paths && room.key.levelId === levelId && (
        <g data-room-highlight={room.key.zoneId} pointerEvents="none">
          <path d={paths.floor} fill="#818cf8" fillOpacity={0.18} fillRule="evenodd" />
          <path
            d={paths.walls}
            fill="none"
            stroke="#818cf8"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
          />
        </g>
      )}
    </>
  )
}
