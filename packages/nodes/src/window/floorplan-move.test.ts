import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  collectLevelWallSegments,
  cornerPair,
  initializeWallLayout,
  LevelNode,
  nearestWallSegment,
  nodeRegistry,
  registerNode,
  runAsSingleSceneHistoryStep,
  TUNING,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { AGENT_OPERATIONS } from '@pascal-app/core/agent-operations'
import { createPlacementFamilyGesture } from '@pascal-app/editor'
import { windowDefinition } from './definition'

// Wrapping is explicit; moving an existing pair apart must clear both links.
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
  initializeWallLayout([south, east, moving, waiting])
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
  const walls = collectLevelWallSegments(useScene.getState().nodes, LEVEL)
  const hit = nearestWallSegment(walls, ...planPoint, TUNING.wall.openingHost)!
  const controller = createPlacementFamilyGesture({
    node: moving,
    definition: windowDefinition.placement!,
    moving: true,
  })
  const gesture = controller.start()
  gesture.preview({
    host: hit.segment.wall,
    point: [hit.along, moving.position[1], 0],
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
  let restoreRegistry: () => void
  const originalRaf = globalThis.requestAnimationFrame
  const originalCancelRaf = globalThis.cancelAnimationFrame
  beforeEach(() => {
    restoreRegistry = nodeRegistry._snapshot()
    registerNode(windowDefinition)
    globalThis.requestAnimationFrame = () => 0
    globalThis.cancelAnimationFrame = () => {}
    useScene.temporal.getState().clear()
    useScene.temporal.getState().resume()
  })
  afterEach(() => {
    restoreRegistry()
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCancelRaf
  })

  test('placing near a corner leaves both windows separate; wrapping is a panel action', () => {
    const moving = seed()
    drop(moving, [5.4, 0.01], true)
    expect(cornerPair(useScene.getState().nodes, windowNode(moving.id))).toBeNull()
    expect(cornerPair(useScene.getState().nodes, windowNode('window_waiting'))).toBeNull()
  })

  test('Alt drops it plain', () => {
    const moving = seed()
    drop(moving, [5.3, 0], true)
    expect(windowNode('window_moving').corner).toBeUndefined()
  })
})

function seedPair() {
  const moving = seed()
  useScene.getState().updateNodes([
    {
      id: moving.id,
      data: {
        position: [5.4, 1.25, 0],
        corner: { end: 'end', partnerId: 'window_waiting', post: 'post' },
      } as Partial<WindowNode>,
    },
    {
      id: 'window_waiting',
      data: { corner: { end: 'start', partnerId: moving.id, post: 'post' } } as Partial<WindowNode>,
    },
  ])
  expect(cornerPair(useScene.getState().nodes, windowNode(moving.id))).not.toBeNull()
  clearSceneHistory()
  useScene.getState().dirtyNodes.clear()
  return windowNode(moving.id)
}

function expectUnwrappedAndUndo(before: WindowNode) {
  expect(windowNode(before.id).corner).toBeUndefined()
  expect(windowNode('window_waiting').corner).toBeUndefined()
  expect(useScene.getState().dirtyNodes.has('window_waiting')).toBe(true)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(windowNode(before.id)).toEqual(before)
  expect(cornerPair(useScene.getState().nodes, windowNode(before.id))).not.toBeNull()
  useScene.temporal.getState().redo()
  expect(windowNode(before.id).corner).toBeUndefined()
  expect(windowNode('window_waiting').corner).toBeUndefined()
}

describe('moving a corner pair through committed edit paths', () => {
  let restoreRegistry: () => void
  beforeEach(() => {
    restoreRegistry = nodeRegistry._snapshot()
    registerNode(windowDefinition)
    useScene.temporal.getState().resume()
  })
  afterEach(() => restoreRegistry())

  for (const view of ['2d', '3d'] as const) {
    for (const changeHost of [false, true]) {
      test(`${view}: ${changeHost ? 'changing host' : 'sliding away'} unwraps in one undo step`, () => {
        const moving = seedPair()
        const host = useScene.getState().nodes[changeHost ? 'wall_east' : 'wall_south']!
        const controller = createPlacementFamilyGesture({
          node: moving,
          definition: windowDefinition.placement!,
          moving: true,
        })
        const gesture = controller.start()
        gesture.preview({
          host,
          point: [3, 1.25, 0],
          parentId: LEVEL,
          view,
          alt: true,
          gridStep: 0,
        })
        expect(controller.proposal()?.valid).toBe(true)
        expect(windowNode(moving.id)).toEqual(moving)
        expect(cornerPair(useScene.getState().nodes, windowNode(moving.id))).not.toBeNull()
        expect(useScene.temporal.getState().pastStates).toHaveLength(0)
        gesture.commit()
        expect(windowNode(moving.id).parentId).toBe(host.id)
        expectUnwrappedAndUndo(moving)
      })
    }
    test(`${view}: cancelling preserves the pair and history`, () => {
      const moving = seedPair()
      const controller = createPlacementFamilyGesture({
        node: moving,
        definition: windowDefinition.placement!,
        moving: true,
      })
      const gesture = controller.start()
      gesture.preview({
        host: useScene.getState().nodes.wall_south!,
        point: [3, 1.25, 0],
        parentId: LEVEL,
        view,
        alt: true,
        gridStep: 0,
      })
      gesture.cancel()
      expect(windowNode(moving.id)).toEqual(moving)
      expect(cornerPair(useScene.getState().nodes, windowNode(moving.id))).not.toBeNull()
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    })
  }

  test('inspector position updates clear both links in their history step', () => {
    const moving = seedPair()
    runAsSingleSceneHistoryStep(useScene, () => {
      useScene.getState().updateNode(moving.id, { position: [3, 1.25, 0] } as Partial<WindowNode>)
    })
    expectUnwrappedAndUndo(moving)
  })

  test('agent move_node clears both links in the applied batch', () => {
    const moving = seedPair()
    const outcome = AGENT_OPERATIONS.move_node(
      useScene.getState().nodes,
      { id: moving.id, by: [-2, 0] },
      {} as never,
    )
    useScene.getState().applyNodeChanges(outcome.changes!)
    expectUnwrappedAndUndo(moving)
  })

  test('editing a valid pair preserves its links', () => {
    const moving = seedPair()
    useScene.getState().updateNodes([
      { id: moving.id, data: { height: 1.4 } as Partial<WindowNode> },
      { id: 'window_waiting', data: { height: 1.4 } as Partial<WindowNode> },
    ])
    expect(cornerPair(useScene.getState().nodes, windowNode(moving.id))).not.toBeNull()
    expect(windowNode(moving.id).corner).toEqual(moving.corner)
  })
  test('a remote commit is applied as sent, without local corner repairs', () => {
    const moving = seedPair()
    useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) => {
      tx.updateNode(moving.id, { position: [2, 1.25, 0] } as Partial<WindowNode>)
    })
    expect(windowNode(moving.id).position[0]).toBe(2)
    expect(windowNode(moving.id).corner).toEqual(moving.corner)
    expect(windowNode('window_waiting').corner).toBeDefined()
  })
})
