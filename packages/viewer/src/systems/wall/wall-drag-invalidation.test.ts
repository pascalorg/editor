import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  LevelNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { subscribeWallRebuilds } from './wall-rebuild-notifications'
import { getPendingWallRebuildCount, runWallBuildFrame } from './wall-system'

let now = 0
let restoreClock = () => {}
const meshes: THREE.Mesh[] = []

beforeEach(() => {
  now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  restoreClock = () => clock.mockRestore()
  useScene.getState().unloadScene()
  sceneRegistry.clear()
})

afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  for (const mesh of meshes.splice(0)) mesh.geometry.dispose()
  sceneRegistry.clear()
  useScene.getState().unloadScene()
  restoreClock()
})

/** A closed room: b meets a and c at its ends; d touches neither of b's junctions. b and d host windows. */
function room() {
  const level = LevelNode.parse({ height: 3 })
  const corners = [0, 6, 6, 0].map((x, i) => [x, i < 2 ? 0 : 6] as [number, number])
  const [a, b, c, d] = corners.map((start, index) =>
    WallNode.parse({ parentId: level.id, start, end: corners[(index + 1) % 4]!, height: 3 }),
  ) as [WallNode, WallNode, WallNode, WallNode]
  const windows = [b, d].map((wall) =>
    WindowNode.parse({ parentId: wall.id, wallId: wall.id, position: [3, 1.2, 0] }),
  )
  b.children = [windows[0]!.id]
  d.children = [windows[1]!.id]
  level.children = [a, b, c, d].map((wall) => wall.id)
  return { level, walls: { a, b, c, d }, windows }
}

test('a wall drag tick rebuilds only the carried wall and its junction neighbours; the next wall follows once on release', async () => {
  const { level, walls, windows } = room()
  const nodes: AnyNode[] = [level, ...Object.values(walls), ...windows]
  useScene.getState().setScene(Object.fromEntries(nodes.map((node) => [node.id, node])), [level.id])
  await new Promise<void>((resolve) => queueMicrotask(resolve))
  for (const wall of Object.values(walls)) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry())
    sceneRegistry.nodes.set(wall.id, mesh)
    sceneRegistry.byType.wall.add(wall.id)
    meshes.push(mesh)
  }
  for (let frame = 0; frame < 20; frame++) {
    now += 200
    runWallBuildFrame()
  }
  expect(getPendingWallRebuildCount()).toBe(0)

  const name = (id: string) =>
    Object.entries(walls).find(([, wall]) => wall.id === id)?.[0] ??
    (windows.some((window) => window.id === id) ? 'window' : id)
  const rebuilt: string[] = []
  const stopRebuilds = subscribeWallRebuilds((id) => rebuilt.push(name(id)))
  const dirty = useScene.getState().dirtyNodes
  const add = dirty.add.bind(dirty)
  const marks: string[] = []
  dirty.add = (id: AnyNodeId) => {
    marks.push(name(id))
    return add(id)
  }

  try {
    for (let tick = 1; tick <= 5; tick++) {
      rebuilt.length = 0
      marks.length = 0
      now += 16
      // The move tool's preview: overrides on the carried wall and its neighbours' linked ends.
      const x = 6 + tick * 0.1
      const preview: Array<[WallNode, Record<string, unknown>]> = [
        [walls.b, { start: [x, 0], end: [x, 6] }],
        [walls.a, { end: [x, 0] }],
        [walls.c, { start: [x, 6] }],
      ]
      useLiveNodeOverrides.getState().setMany(preview.map(([wall, patch]) => [wall.id, patch]))
      for (const [wall] of preview) useScene.getState().markDirty(wall.id)
      runWallBuildFrame()
      // No opening or far wall is marked, by the tool or by the rebuild.
      expect(marks.sort()).toEqual(['a', 'b', 'c'])
      expect(rebuilt.sort()).toEqual(['a', 'b', 'c'])
    }
    expect(getPendingWallRebuildCount()).toBe(1)

    // Release drains on the next frame, without waiting for the drag debounce.
    rebuilt.length = 0
    useLiveNodeOverrides.getState().clearAll()
    now += 16
    runWallBuildFrame()
    runWallBuildFrame()
    expect(rebuilt.filter((id) => id === 'd')).toEqual(['d'])
    expect(new Set(rebuilt).size).toBe(rebuilt.length)
    expect(getPendingWallRebuildCount()).toBe(0)
  } finally {
    stopRebuilds()
    dirty.add = add
  }
})

test('commit and undo rebuild junction neighbours in the commit frame with identical restored geometry', async () => {
  const { level, walls } = room()
  const nodes: AnyNode[] = [level, ...Object.values(walls)]
  for (const wall of Object.values(walls)) wall.children = []
  const original = Object.fromEntries(nodes.map((node) => [node.id, node]))
  useScene.getState().setScene(original, [level.id])
  await new Promise<void>((resolve) => queueMicrotask(resolve))
  for (const wall of Object.values(walls)) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry())
    sceneRegistry.nodes.set(wall.id, mesh)
    sceneRegistry.byType.wall.add(wall.id)
    meshes.push(mesh)
  }
  runWallBuildFrame()
  const positions = () => meshes.map((mesh) => Array.from(mesh.geometry.attributes.position!.array))
  const before = positions()
  const rebuilt: string[] = []
  const stop = subscribeWallRebuilds((id) => rebuilt.push(id))
  try {
    for (const node of [{ ...walls.b, thickness: 0.4 }, walls.b]) {
      useScene.setState({ nodes: { ...original, [node.id]: node } })
      useScene.getState().markDirty(node.id)
      rebuilt.length = 0
      now += 16
      runWallBuildFrame()
      expect(new Set(rebuilt)).toEqual(new Set([walls.a.id, walls.b.id, walls.c.id]))
      expect(getPendingWallRebuildCount()).toBe(0)
      if (node !== walls.b) expect(positions()).not.toEqual(before)
    }
    expect(positions()).toEqual(before)
  } finally {
    stop()
  }
})
