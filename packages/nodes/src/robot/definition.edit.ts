import type { HandleDescriptor, RobotNode as RobotNodeType } from '@pascal-app/core'
import type { FloorplanNodeExtension } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { robotNodeExtent } from './extent'
import { robotRotateAffordance } from './floorplan-affordances'
import { robotFloorplanMoveTarget } from './floorplan-move'
import { robotParametrics } from './parametrics'
import type { RobotNode } from './schema'
import { robotPlacement } from './stored-placement'

const HANDLE_LIFT = 0.02
const MOVE_FRONT_OFFSET = 0.35
const ROTATE_RING_OFFSET = 0.06

/** Half the robot's plan extent along its own X and Z, and its centre there. */
function planHalf(node: RobotNodeType) {
  const { min, max } = robotNodeExtent(node)
  return {
    centre: [(min[0] + max[0]) / 2, (min[2] + max[2]) / 2] as const,
    half: [(max[0] - min[0]) / 2, (max[2] - min[2]) / 2] as const,
  }
}

function robotRotateHandle(): HandleDescriptor<RobotNodeType> {
  return {
    kind: 'arc-resize',
    axis: 'angular',
    shape: 'rotate',
    apply: (initial, delta) => ({ rotation: robotPlacement(initial).rotation - delta }),
    placement: {
      position: (node) => {
        const { centre, half } = planHalf(node)
        const reach = Math.hypot(half[0], half[1]) + ROTATE_RING_OFFSET
        return [centre[0] + reach * Math.SQRT1_2, HANDLE_LIFT, centre[1] + reach * Math.SQRT1_2]
      },
      rotationY: () => -Math.PI / 4,
    },
    decoration: {
      kind: 'ring',
      radius: (node) => {
        const { half } = planHalf(node)
        return Math.hypot(half[0], half[1]) + ROTATE_RING_OFFSET
      },
      center: (node) => {
        const { centre } = planHalf(node)
        return [centre[0], 0, centre[1]]
      },
      y: () => HANDLE_LIFT,
    },
  }
}

function robotMoveHandle(): HandleDescriptor<RobotNodeType> {
  return {
    kind: 'translate',
    placement: {
      position: (node) => {
        const { centre, half } = planHalf(node)
        return [centre[0], HANDLE_LIFT, centre[1] + half[1] + MOVE_FRONT_OFFSET]
      },
    },
    // A robot parked at a height (a drone) keeps it: only the plan position moves.
    apply: (initial, position) => ({
      position: [position[0], robotPlacement(initial).position[1], position[2]],
    }),
    snapExtents: (node) => {
      const { half } = planHalf(node)
      return [half[0] * 2, half[1] * 2]
    },
  }
}

export const robotEditContribution: NodeEditContribution<typeof RobotNode> = {
  snapProfile: 'item',
  parametrics: robotParametrics,
  handles: [robotRotateHandle(), robotMoveHandle()],
  floorplanMoveTarget: robotFloorplanMoveTarget,
  floorplanAffordances: {
    'robot-rotate': robotRotateAffordance,
  },
  tool: () => import('./tool'),
  extensions: {
    'pascal:editor/floorplan': {
      tool: () => import('./floorplan-tool'),
    } satisfies FloorplanNodeExtension<RobotNodeType>,
  },
  toolHints: [
    { key: 'Left click', label: 'Place robot' },
    { key: 'R / T', label: 'Rotate robot' },
    { key: 'Esc', label: 'Cancel' },
  ],
}
