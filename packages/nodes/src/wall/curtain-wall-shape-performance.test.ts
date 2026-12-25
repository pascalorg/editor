import { afterEach, expect, test } from 'bun:test'
import { LevelNode, sceneRegistry, useScene, WallNode, WindowNode } from '@pascal-app/core'

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => undefined

const initial = useScene.getState()

afterEach(() => {
  sceneRegistry.clear()
  useScene.setState(initial)
})

test('each curtain window top shape produces a fresh wall body in one frame', async () => {
  const level = LevelNode.parse({ height: 3 })
  const wall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [30, 0],
    wallType: 'curtain',
    curtainWall: {
      columns: { layout: 'count', count: 32 },
      rows: { layout: 'count', count: 32 },
    },
  })
  const window = WindowNode.parse({
    parentId: wall.id,
    wallId: wall.id,
    position: [15, 1.5, 0],
    width: 1.2,
    height: 1.2,
    openingShape: 'rectangle',
  })
  wall.children = [window.id]
  level.children = [wall.id]
  useScene.setState({
    nodes: { [level.id]: level, [wall.id]: wall, [window.id]: window },
    dirtyNodes: new Set([wall.id]),
  })
  const view = await mountWalls([wall.id])
  try {
    await view.settle()
    const body = () => view.parts(wall.id).find((p) => !p.metadata?.shadowOnly)!
    for (const openingShape of ['rounded', 'rectangle', 'arch', 'rectangle'] as const) {
      const previous = body()
      useScene.getState().updateNode(window.id, { openingShape })
      useScene.getState().markDirty(wall.id)
      await view.settle()
      expect(useScene.getState().dirtyNodes.has(wall.id)).toBe(false)
      expect(body()).not.toBe(previous)
      expect(body().positions.length).toBeGreaterThan(0)
      expect(view.engine.documentCompiler!.pendingCount).toBe(0)
    }
  } finally {
    await view.dispose()
  }
})

import { mountWalls } from '../__tests__/compiled-scene'
