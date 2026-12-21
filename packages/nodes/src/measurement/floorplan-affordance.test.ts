import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  LevelNode,
  MeasurementNode,
  nodeRegistry,
  registerNode,
  type SceneApi,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { wallDefinition } from '../wall/definition'
import { measurementMoveVertexAffordance } from './floorplan-affordance'

globalThis.requestAnimationFrame ??= (callback: FrameRequestCallback) => {
  callback(0)
  return 0
}
globalThis.cancelAnimationFrame ??= () => {}

const MODIFIERS = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }

beforeEach(() => {
  nodeRegistry._reset()
  registerNode(wallDefinition)
  useLiveNodeOverrides.getState().clearAll()
})
afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  useScene.setState({ nodes: {} } as never)
  nodeRegistry._reset()
})

test('an elevated vertex dragged onto a wall face takes the wall height of the scene as it stands', () => {
  const level = LevelNode.parse({ id: 'level_measure_drag', height: 3 })
  const wall = WallNode.parse({
    id: 'wall_measure_drag',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    thickness: 0.1,
  })
  const measurement = MeasurementNode.parse({
    id: 'measurement_drag',
    parentId: level.id,
    measurement: {
      kind: 'distance',
      points: [
        [2, 2.8, 1],
        [2, 2.8, 3],
      ],
    },
  })
  level.children = [wall.id, measurement.id]
  const start = { [level.id]: level, [wall.id]: wall, [measurement.id]: measurement } as Record<
    AnyNodeId,
    AnyNode
  >
  useScene.setState({ nodes: start } as never)
  let live = start
  const session = measurementMoveVertexAffordance.start({
    node: measurement,
    payload: { vertexIndex: 0 },
    nodes: start,
    initialPlanPoint: [2, 1],
    gridSnapStep: 0.1,
    sceneApi: { nodes: () => live } as unknown as SceneApi,
  })
  // The storey is lowered while the handle is held.
  live = { ...start, [level.id]: LevelNode.parse({ ...level, height: 2.4 }) }
  useScene.setState({ nodes: live } as never)
  session.apply({ planPoint: [2, 0.05], modifiers: MODIFIERS })
  session.commit?.()

  const anchor = (useScene.getState().nodes[measurement.id] as MeasurementNode).measurement
  const first = anchor.kind === 'distance' ? anchor.points[0] : undefined
  expect(first && !Array.isArray(first) ? first.reference.parameters?.height : null).toBeCloseTo(
    2.4,
  )
})
