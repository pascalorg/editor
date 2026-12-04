import { expect, spyOn, test } from 'bun:test'
import { ElementNode, LevelNode, sceneRegistry, useScene } from '@pascal-app/core'
import { Group } from 'three'
import { pendingSceneBuildCount } from './index'

test('scene readiness scans a shared large child list once and follows replaced membership', () => {
  const original = useScene.getState()
  const children = Array.from({ length: 2000 }, (_, i) => `element_ready${i}` as const)
  const level = LevelNode.parse({ id: 'level_ready', children })
  const nodes = Object.fromEntries(
    children.map((id) => [
      id,
      ElementNode.parse({
        id,
        parentId: level.id,
        containedIn: level.id,
        bimClass: 'building-element-proxy',
      }),
    ]),
  )
  // Count reads rather than wall time: rescanning the array for every dirty node is quadratic.
  let reads = 0
  const list = new Proxy([...level.children], {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  const state = {
    ...original,
    nodes: { ...nodes, [level.id]: { ...level, children: list } },
    rootNodeIds: [level.id],
    dirtyNodes: new Set(children),
  }
  const read = spyOn(useScene, 'getState').mockImplementation(() => state)
  sceneRegistry.nodes.set(level.id, new Group())
  try {
    pendingSceneBuildCount()
    pendingSceneBuildCount()
    expect(reads).toBeGreaterThan(0)
    expect(reads).toBeLessThanOrEqual(4000)
    state.nodes[level.id] = { ...level, children: [] }
    expect(pendingSceneBuildCount()).toBe(0)
  } finally {
    read.mockRestore()
    sceneRegistry.nodes.delete(level.id)
  }
})
