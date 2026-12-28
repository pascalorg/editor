import { afterEach, expect, test } from 'bun:test'
import {
  DoorNode,
  initializeWallLayout,
  LevelNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { Raycaster, Vector3 } from 'three'

const initial = useScene.getState()
afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  sceneRegistry.clear()
  useScene.setState(initial)
})

test('curtain door width previews rebuild a clear opening and cancel without document writes', async () => {
  const level = LevelNode.parse({ height: 3 })
  const wall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    wallType: 'curtain',
  })
  const door = DoorNode.parse({
    parentId: wall.id,
    wallId: wall.id,
    position: [1.5, 1.05, 0],
    width: 0.9,
  })
  wall.children = [door.id]
  level.children = [wall.id]
  initializeWallLayout([wall, door])
  useScene.setState({
    nodes: { [level.id]: level, [wall.id]: wall, [door.id]: door },
    dirtyNodes: new Set([wall.id]),
  })
  const view = await mountWalls([wall.id])
  const body = () => view.parts(wall.id).filter((p) => !p.metadata?.shadowOnly)
  const count = () => body().reduce((sum, p) => sum + p.positions.length / 3, 0)
  const hit = (x: number, y: number) =>
    view.engine.compiler
      .pick(new Raycaster(new Vector3(x, y, 2), new Vector3(0, 0, -1)))
      .filter((h) => h.object.userData.nodeId === wall.id)
  try {
    await view.settle()
    const committedVertexCount = count()
    expect(hit(0.85, 1).length).toBeGreaterThan(0)
    useLiveNodeOverrides.getState().set(door.id, { width: 1.6 })
    await view.settle()
    expect(count()).toBeGreaterThan(committedVertexCount)
    expect(hit(0.85, 1)).toHaveLength(0)
    expect(hit(0.675, 1)[0]?.object.userData.paletteIndex).toBe(0)
    expect(hit(0.85, 2.4)[0]?.object.userData.paletteIndex).toBe(1)
    expect(useScene.getState().nodes[door.id]).toEqual(door)
    useLiveNodeOverrides.getState().clear(door.id)
    await view.settle()
    expect(count()).toBe(committedVertexCount)
    expect(hit(0.85, 1).length).toBeGreaterThan(0)
    expect(useScene.getState().nodes[door.id]).toEqual(door)
  } finally {
    await view.dispose()
  }
})

import { mountWalls } from '../__tests__/compiled-scene'
