import {
  ELEVATOR_MIN_CAB_DIMENSION,
  ELEVATOR_MIN_CAB_HEIGHT,
  type ElevatorNode as ElevatorNodeType,
  getElevatorCabDepth,
  getElevatorCabWidth,
  getElevatorShaftDepth,
  getElevatorShaftWallThickness,
  getElevatorShaftWidth,
  type CanonicalHandleDescriptor as HandleDescriptor,
  normalizeElevatorDimensions,
  resolveElevatorDimensions,
  resolveElevatorLevels,
} from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { ownedOpeningAffectedIds } from '../floor-opening/owner-preview'
import { elevatorPaint } from './paint'
import { elevatorParametrics } from './parametrics'
import type { ElevatorNode } from './schema'

const SIDE_HANDLE_OFFSET = 0.22

const HEIGHT_HANDLE_OFFSET = 0.3

const MOVE_FRONT_OFFSET = 0.35

const MIN_ELEVATOR_DIM = ELEVATOR_MIN_CAB_DIMENSION

const MIN_CAB_HEIGHT = ELEVATOR_MIN_CAB_HEIGHT

const ROTATE_CORNER_OFFSET = 0.4

const ROTATE_RING_OFFSET = 0.08

// Symmetric width / depth arrows around the cab footprint. The descriptor
// edits the CAB dimension (`width` / `depth`) — but the arrow must sit
// outside the SHAFT shell so it doesn't disappear inside the rendered
// elevator. Placement uses the shaft's outer extent + wall thickness +
// padding so the arrow clears the visible body on both `solid` and
// `glass` shafts. `anchor: 'center'` means dragging outward grows the
// full span 2× the pointer delta; node.position stays put.
function elevatorAxisHandle(axis: 'x' | 'z'): HandleDescriptor<ElevatorNodeType> {
  return {
    kind: 'extent',
    axis,
    anchor: 'center',
    min: MIN_ELEVATOR_DIM,
    currentValue: (n) =>
      axis === 'x' ? resolveElevatorDimensions(n).width : resolveElevatorDimensions(n).depth,
    apply: (n, newValue) =>
      normalizeElevatorDimensions({
        ...n,
        ...(axis === 'x' ? { width: newValue } : { depth: newValue }),
      }),
    placement: {
      position: (n) => {
        const cabWidth = getElevatorCabWidth(n)
        const cabDepth = getElevatorCabDepth(n)
        const wallThickness = getElevatorShaftWallThickness(n)
        const outerHalf =
          axis === 'x'
            ? getElevatorShaftWidth(n, cabWidth) / 2 + wallThickness
            : getElevatorShaftDepth(n, cabDepth) / 2 + wallThickness
        const yMid = Math.max(n.cabHeight, MIN_CAB_HEIGHT) / 2
        return axis === 'x'
          ? [outerHalf + SIDE_HANDLE_OFFSET, yMid, 0]
          : [0, yMid, outerHalf + SIDE_HANDLE_OFFSET]
      },
    },
  }
}

// Cab-height arrow — `anchor: 'min'` keeps the cab floor fixed and grows
// the cab upward. The arrow itself sits above the full SHAFT top (not
// just the cab) so a multi-level elevator's arrow appears outside the
// rendered body rather than buried inside the shaft. `resolveElevatorLevels`
// walks the building's level chain to find shaftTopY; the fallback
// (cabHeight + 0.3) matches the renderer's own when no service levels
// are configured yet.
function elevatorCabHeightHandle(): HandleDescriptor<ElevatorNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    min: MIN_CAB_HEIGHT,
    currentValue: (n) => Math.max(n.cabHeight, MIN_CAB_HEIGHT),
    apply: (n, newValue) => normalizeElevatorDimensions({ ...n, cabHeight: newValue }),
    placement: {
      position: (n, scene) => {
        const { shaftTopY } = resolveElevatorLevels(n, scene.nodes())
        const cabTop = Math.max(n.cabHeight, MIN_CAB_HEIGHT) + 0.3
        const top = Math.max(shaftTopY, cabTop)
        return [0, top + HEIGHT_HANDLE_OFFSET, 0]
      },
    },
  }
}

// Rotation handle — sits at the front-right corner of the shaft
// footprint. `arc-resize` does the angular drag math (raycasts a
// horizontal plane at the arrow's Y, measures cursor angle around the
// elevator's local origin, returns the delta to apply). On hover or
// drag the decoration ring traces the shaft's bounding circle through
// all four corners — same idiom as the column radius ring.

const elevatorHandles: HandleDescriptor<ElevatorNodeType>[] = [
  elevatorAxisHandle('x'),
  elevatorAxisHandle('z'),
  elevatorCabHeightHandle(),
]

export const elevatorEditContribution: NodeEditContribution<typeof ElevatorNode> = {
  floorplanAffectedIds: ownedOpeningAffectedIds,
  placement: {
    goesOn: [{ facing: 'up', takes: 'load', carries: false }],
    pose: 'vertical',
    snapTo: ['axis'],
    // The storeys it serves say how high it stands, not the floor it was put on.
    fit: ({ surfaceBinding: _, surfaceRotation: __, hostedBy: ___, ...lift }, { from }) => ({
      node: {
        ...lift,
        position: [lift.position[0], from.surfaceBinding ? 0 : from.position[1], lift.position[2]],
      },
    }),
    arrive: (lift, { nodes, levelId }) => {
      const level = levelId ? nodes[levelId] : undefined
      const building = level?.parentId ? nodes[level.parentId] : undefined
      if (!level || lift.fromLevelId || lift.toLevelId || building?.type !== 'building')
        return { node: lift }
      const levels = building.children
        .map((id) => nodes[id])
        .filter((n) => n?.type === 'level')
        .sort((a, b) => a.level - b.level)
      const index = levels.findIndex((n) => n.id === level.id)
      return {
        node: {
          ...lift,
          fromLevelId: level.id,
          defaultLevelId: level.id,
          // Left open under the last storey, so the lift goes up to the one added over it.
          toLevelId: levels[index + 1]?.id ?? null,
        },
      }
    },
  },
  preview: () => import('./preview'),
  snapProfile: 'structural',
  // Placed as a footprint (R/T rotates), not a directional draw → no angle-lock
  // mode. The toolHints presence routes it through the contextual HUD so the
  // snapping chip shows during placement.
  snapDraftDirectional: false,
  capabilities: {
    paint: elevatorPaint,
  },
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer.edit'),
  },
  parametrics: elevatorParametrics,
  handles: elevatorHandles,
}
