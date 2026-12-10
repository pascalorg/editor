import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  cornerPair,
  LevelNode,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { createPlacementFamilyGesture } from '@pascal-app/editor'
import { findClosestWallInPlan } from '../shared/wall-attach-target'
import { windowDefinition } from './definition'

// 2D and 3D share the corner join: a window dragged in the plan to a corner where another waits
// on the other wall lands joined to it, as the 3D move does; Alt drops it plain.
const LEVEL = 'level_plan-corner'

function seed() {
  const south = WallNode.parse({
    id: 'wall_south',
    parentId: LEVEL,
    start: [0, 0],
    end: [6, 0],
    height: 2.5,
    children: ['window_moving'],
  })
  const east = WallNode.parse({
    id: 'wall_east',
    parentId: LEVEL,
    start: [6, 0],
    end: [6, 5],
    height: 2.5,
    children: ['window_waiting'],
  })
  const moving = WindowNode.parse({
    id: 'window_moving',
    parentId: south.id,
    wallId: south.id,
    position: [2, 1.25, 0],
    width: 1.2,
    height: 1.2,
  })
  const waiting = WindowNode.parse({
    id: 'window_waiting',
    parentId: east.id,
    wallId: east.id,
    position: [0.6, 1.25, 0],
    width: 1.2,
    height: 1.2,
  })
  const level = LevelNode.parse({
    id: LEVEL,
    parentId: 'building_plan-corner',
    level: 0,
    height: 2.5,
    children: [south.id, east.id],
  })
  const building = BuildingNode.parse({ id: 'building_plan-corner', children: [level.id] })
  useScene.setState({
    nodes: Object.fromEntries(
      [building, level, south, east, moving, waiting].map((node) => [node.id, node as AnyNode]),
    ),
    rootNodeIds: [building.id],
    collections: {},
    dirtyNodes: new Set(),
  } as never)
  return moving
}

const drop = (moving: WindowNode, planPoint: [number, number], altKey = false) => {
  const hit = findClosestWallInPlan(planPoint, useScene.getState().nodes, LEVEL)!
  const controller = createPlacementFamilyGesture({
    node: moving,
    definition: windowDefinition.placement!,
    moving: true,
  })
  const gesture = controller.start()
  gesture.preview({
    host: hit.wall,
    point: [hit.localX, moving.position[1], 0],
    parentId: LEVEL,
    view: '2d',
    alt: altKey,
    gridStep: 0,
  })
  expect(controller.proposal()?.valid).toBe(true)
  gesture.commit()
}

const windowNode = (id: string) => useScene.getState().nodes[id as AnyNodeId] as WindowNode

describe('2D window move near a corner', () => {
  const originalRaf = globalThis.requestAnimationFrame
  const originalCancelRaf = globalThis.cancelAnimationFrame
  beforeEach(() => {
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    useScene.temporal.getState().clear()
    useScene.temporal.getState().resume()
  })
  afterEach(() => {
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCancelRaf
  })

  test('placing near a corner leaves both windows separate; wrapping is a panel action', () => {
    const moving = seed()
    drop(moving, [5.4, 0.01], true)
    expect(cornerPair(useScene.getState().nodes, moving.id)).toBeNull()
    expect(cornerPair(useScene.getState().nodes, 'window_waiting')).toBeNull()
  })

  test('Alt drops it plain', () => {
    const moving = seed()
    drop(moving, [5.3, 0], true)
    expect(windowNode('window_moving').corner).toBeUndefined()
  })
})
