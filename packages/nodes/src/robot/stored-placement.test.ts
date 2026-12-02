import { describe, expect, test } from 'bun:test'
import { AnyNode, type GeometryContext, type RobotNode } from '@pascal-app/core'
import { robotFootprint, robotNodeExtent } from './extent'
import { buildRobotFloorplan } from './floorplan'
import { robotFloorplanMoveTarget } from './floorplan-move'
import { configureRobotExtents } from './host'
import { robotPlacement } from './stored-placement'

/**
 * A stored robot is not parsed when a scene opens, so its placement may not be numbers: every
 * path that shows it (the footprint, the plan, the move, the drawing, the inspector) reads it
 * through one reader that falls back to 0, and none of them throws.
 */

const stored = (placement: Record<string, unknown>) =>
  ({ ...(AnyNode.parse({ type: 'robot' }) as unknown as RobotNode), ...placement }) as RobotNode

const finite = (values: readonly number[]) => values.every(Number.isFinite)

describe('a stored placement that is not numbers', () => {
  test('reads as 0 where it is not, and as stored where it is', () => {
    expect(robotPlacement(stored({ position: null, rotation: 'north' }))).toEqual({
      position: [0, 0, 0],
      rotation: 0,
    })
    expect(robotPlacement(stored({ position: [1, 'up', Number.NaN], rotation: 0.5 }))).toEqual({
      position: [1, 0, 0],
      rotation: 0.5,
    })
    expect(robotPlacement(stored({ position: [1, 2, 3], rotation: -1 }))).toEqual({
      position: [1, 2, 3],
      rotation: -1,
    })
  })

  test('leaves the footprint, the plan and the move finite', () => {
    for (const placement of [{ position: null }, { position: 'here', rotation: null }]) {
      const robot = stored(placement)
      const footprint = robotFootprint(robot)
      expect(
        finite([...footprint.position!, ...footprint.rotation!, ...footprint.dimensions]),
      ).toBe(true)
      const plan = buildRobotFloorplan(robot, {
        viewState: { selected: true },
      } as unknown as GeometryContext)
      expect(JSON.stringify(plan)).not.toContain('null')
      const move = robotFloorplanMoveTarget({ node: robot } as never)
      expect(move.canCommit()).toBe(false)
    }
  })
})

describe("what a robot occupies, when its host's catalog measured it", () => {
  const hosted = {
    ...(AnyNode.parse({ type: 'robot' }) as unknown as RobotNode),
    description: { format: 'urdf', id: 'quadruped', source: 'a-catalog' },
    position: [4, 0.33, 2],
  } as RobotNode

  test('is the fallback box until the host says, then what the host states', () => {
    try {
      expect(robotNodeExtent(hosted)).toMatchObject({ known: false, max: [0.3, 1, 0.3] })
      configureRobotExtents(({ description }) =>
        description.id === 'quadruped'
          ? { max: [0.33, 0.09, 0.16], min: [-0.37, -0.33, -0.16] }
          : null,
      )
      expect(robotNodeExtent(hosted)).toEqual({
        known: true,
        max: [0.33, 0.09, 0.16],
        min: [-0.37, -0.33, -0.16],
      })
      const { dimensions } = robotFootprint(hosted)
      expect(dimensions[0]).toBeCloseTo(0.7)
      expect(dimensions[2]).toBeCloseTo(0.32)
    } finally {
      configureRobotExtents(null)
    }
  })

  test('never replaces the extent of a description the kind ships', () => {
    try {
      const shipped = AnyNode.parse({ type: 'robot' }) as unknown as RobotNode
      const own = robotNodeExtent(shipped)
      configureRobotExtents(() => ({ max: [9, 9, 9], min: [-9, -9, -9] }))
      expect(robotNodeExtent(shipped)).toEqual(own)
    } finally {
      configureRobotExtents(null)
    }
  })
})
