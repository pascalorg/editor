import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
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
import { beginFrameWork, endFrameWork } from '../../lib/frame-work'
import * as miterCache from './level-miter-cache'
import { drainStats } from './wall-build-lifecycle'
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
      expect(rebuilt.sort()).toEqual([walls.a.id, walls.b.id, walls.c.id].sort())
      expect(getPendingWallRebuildCount()).toBe(0)
      if (node !== walls.b) expect(positions()).not.toEqual(before)
    }
    expect(positions()).toEqual(before)
  } finally {
    stop()
  }
})

async function mountedRoom() {
  const { level, walls } = room()
  for (const wall of Object.values(walls)) wall.children = []
  useScene
    .getState()
    .setScene(Object.fromEntries([level, ...Object.values(walls)].map((node) => [node.id, node])), [
      level.id,
    ])
  await new Promise<void>((resolve) => queueMicrotask(resolve))
  for (const wall of Object.values(walls)) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry())
    sceneRegistry.nodes.set(wall.id, mesh)
    sceneRegistry.byType.wall.add(wall.id)
    meshes.push(mesh)
  }
  runWallBuildFrame()
  return walls
}

test('a pending neighbour dirtied before release rebuilds once, with dirty walls first', async () => {
  const walls = await mountedRoom()
  useLiveNodeOverrides.getState().set(walls.b.id, { thickness: 0.3 })
  useScene.getState().markDirty(walls.b.id)
  runWallBuildFrame()
  expect(getPendingWallRebuildCount()).toBe(2)
  useLiveNodeOverrides.getState().clearAll()
  for (const wall of [walls.a, walls.b, walls.c]) useScene.getState().markDirty(wall.id)
  const rebuilt: string[] = []
  const stop = subscribeWallRebuilds((id) => rebuilt.push(id))
  try {
    runWallBuildFrame()
    expect(rebuilt.slice(0, 3).sort()).toEqual([walls.a.id, walls.b.id, walls.c.id].sort())
    expect(rebuilt.slice(3)).toEqual([walls.d.id])
    expect(getPendingWallRebuildCount()).toBe(0)
  } finally {
    stop()
  }
})

test('small live room pushes keep linked walls together even across the progressive budget', async () => {
  const walls = await mountedRoom()
  const linked = [walls.a, walls.b, walls.c]
  useLiveNodeOverrides.getState().setMany(linked.map((wall) => [wall.id, { thickness: 0.3 }]))
  for (const wall of linked) useScene.getState().markDirty(wall.id)
  const rebuilt: string[] = []
  const stop = subscribeWallRebuilds((id) => rebuilt.push(id))
  try {
    runWallBuildFrame({
      buildGeometry: (_wall, geometry) => {
        now += 5
        return geometry
      },
    })
    expect(rebuilt).toEqual(linked.map((wall) => wall.id))
  } finally {
    stop()
  }
})

test('heavy dirty walls retain priority over pending neighbours and preserve the heavy exit', async () => {
  const walls = await mountedRoom()
  const openings = Array.from({ length: 6 }, () =>
    WindowNode.parse({ parentId: walls.b.id, wallId: walls.b.id }),
  )
  useScene.setState({
    nodes: {
      ...useScene.getState().nodes,
      [walls.b.id]: { ...walls.b, children: openings.map((node) => node.id) },
      ...Object.fromEntries(openings.map((node) => [node.id, node])),
    },
  })
  useScene.getState().dirtyNodes.clear()
  useScene.getState().markDirty(walls.a.id)
  useScene.getState().markDirty(walls.b.id)
  const rebuilt: string[] = []
  const stop = subscribeWallRebuilds((id) => rebuilt.push(id))
  const heavyBefore = drainStats.heavyExits
  try {
    runWallBuildFrame()
    expect(rebuilt).toEqual([walls.a.id])
    expect(drainStats.heavyExits).toBe(heavyBefore + 1)
    expect(useScene.getState().dirtyNodes.has(walls.b.id)).toBe(true)
    expect(getPendingWallRebuildCount()).toBeGreaterThan(0)
    rebuilt.length = 0
    runWallBuildFrame()
    expect(rebuilt[0]).toBe(walls.b.id)
    expect(new Set(rebuilt).size).toBe(rebuilt.length)
  } finally {
    stop()
  }
})

test('work before WallSystem spends the frame budget before any indivisible build starts', async () => {
  const walls = await mountedRoom()
  useScene.getState().markDirty(walls.b.id)
  beginFrameWork()
  // Past the settle budget a committed edit's walls get (24 ms, less a 2 ms reserve).
  now += 23
  try {
    runWallBuildFrame()
    expect(useScene.getState().dirtyNodes.has(walls.b.id)).toBe(true)
    expect(drainStats.wallsConsumedThisFrame).toBe(0)
  } finally {
    endFrameWork()
  }
  runWallBuildFrame()
  expect(useScene.getState().dirtyNodes.has(walls.b.id)).toBe(false)
})

test('persistent upstream budget exhaustion cannot strand dirty walls or pending neighbours', async () => {
  const walls = await mountedRoom()
  useScene.getState().updateNode(walls.b.id, { thickness: 0.4 })
  useScene.getState().markDirty(walls.b.id)
  const rebuilt: string[] = []
  const stop = subscribeWallRebuilds((id) => rebuilt.push(id))
  try {
    for (let frame = 0; frame < 12; frame++) {
      beginFrameWork()
      // Upstream work exhausts the whole settle budget every frame.
      now += 24
      runWallBuildFrame()
      endFrameWork()
      expect(drainStats.wallsConsumedThisFrame).toBeLessThanOrEqual(1)
    }
    expect(useScene.getState().dirtyNodes.has(walls.b.id)).toBe(false)
    expect(getPendingWallRebuildCount()).toBe(0)
    expect(rebuilt.sort()).toEqual([walls.a.id, walls.b.id, walls.c.id].sort())
  } finally {
    endFrameWork()
    stop()
  }
})

test('a progressive level invalidation rebuilds each wall once without cycling back across waves', async () => {
  const level = LevelNode.parse({ height: 3 })
  const walls = Array.from({ length: 80 }, (_, i) =>
    WallNode.parse({ parentId: level.id, start: [i * 4, 0], end: [(i + 1) * 4, 0] }),
  )
  level.children = walls.map((wall) => wall.id)
  useScene
    .getState()
    .setScene(Object.fromEntries([level, ...walls].map((node) => [node.id, node])), [level.id])
  await Promise.resolve()
  for (const wall of walls) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry())
    sceneRegistry.nodes.set(wall.id, mesh)
    sceneRegistry.byType.wall.add(wall.id)
    meshes.push(mesh)
  }
  runWallBuildFrame()
  useScene.getState().invalidateHydration()
  for (const wall of walls) useScene.getState().markDirty(wall.id)
  const rebuilt: string[] = []
  const stop = subscribeWallRebuilds((id) => rebuilt.push(id))
  try {
    for (let frame = 0; frame < 30; frame++) runWallBuildFrame()
    expect(rebuilt.length).toBe(walls.length)
    expect(new Set(rebuilt).size).toBe(walls.length)
    expect(getPendingWallRebuildCount()).toBe(0)
    expect(walls.some((wall) => useScene.getState().dirtyNodes.has(wall.id))).toBe(false)
  } finally {
    stop()
  }
})

test('wall frames reuse the level wall array and use solved junctions for adjacency', async () => {
  const walls = await mountedRoom()
  const miters = spyOn(miterCache, 'getCachedLevelMiters')
  const scan = spyOn(core, 'getAdjacentWallIds')
  const solved = spyOn(miterCache, 'getMiterAdjacentWallIds')
  try {
    for (let frame = 0; frame < 3; frame++) {
      useScene.getState().markDirty(walls.b.id)
      runWallBuildFrame()
    }
    expect(miters.mock.calls.length).toBeGreaterThanOrEqual(3)
    const initial = miters.mock.calls[0]![1]
    expect(miters.mock.calls.every((call) => call[1] === initial)).toBe(true)
    expect(solved.mock.calls.length).toBeGreaterThan(0)
    expect(scan).not.toHaveBeenCalled()

    useLiveNodeOverrides.getState().set(walls.b.id, { thickness: 0.4 })
    useScene.getState().markDirty(walls.b.id)
    runWallBuildFrame()
    const preview = miters.mock.calls.at(-1)![1]
    expect(preview).not.toBe(initial)
    expect(preview.find((wall) => wall.id === walls.b.id)?.thickness).toBe(0.4)
    useLiveNodeOverrides.getState().clearAll()
    useScene.getState().markDirty(walls.b.id)
    runWallBuildFrame()
    expect(miters.mock.calls.at(-1)![1].find((wall) => wall.id === walls.b.id)?.thickness).toBe(
      walls.b.thickness,
    )

    useScene.setState({
      nodes: { ...useScene.getState().nodes, [walls.b.id]: { ...walls.b, thickness: 0.5 } },
    })
    useScene.getState().markDirty(walls.b.id)
    runWallBuildFrame()
    expect(miters.mock.calls.at(-1)![1].find((wall) => wall.id === walls.b.id)?.thickness).toBe(0.5)
  } finally {
    miters.mockRestore()
    scan.mockRestore()
    solved.mockRestore()
  }
})

test('override changes reopen already built neighbours while the same dirty wave is pending', async () => {
  const level = LevelNode.parse({ height: 3 })
  const walls = Array.from({ length: 20 }, (_, i) =>
    WallNode.parse({ parentId: level.id, start: [i * 4, 0], end: [(i + 1) * 4, 0] }),
  )
  level.children = walls.map((wall) => wall.id)
  useScene
    .getState()
    .setScene(Object.fromEntries([level, ...walls].map((node) => [node.id, node])), [level.id])
  await Promise.resolve()
  for (const wall of walls) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry())
    meshes.push(mesh)
    sceneRegistry.nodes.set(wall.id, mesh)
    sceneRegistry.byType.wall.add(wall.id)
  }
  runWallBuildFrame()
  useScene.getState().invalidateHydration()
  for (const wall of walls) useScene.getState().markDirty(wall.id)
  const costly = {
    buildGeometry: (_wall: WallNode, geometry: THREE.BufferGeometry) => {
      // A whole settle-frame budget per wall.
      now += 24
      return geometry
    },
  }
  runWallBuildFrame(costly)
  expect(useScene.getState().dirtyNodes.has(walls[0]!.id)).toBe(false)
  expect(useScene.getState().dirtyNodes.has(walls[1]!.id)).toBe(true)
  const before = drainStats.neighbourEnqueues
  useLiveNodeOverrides.getState().set(walls[1]!.id, { thickness: 0.4 })
  runWallBuildFrame(costly)
  expect(drainStats.neighbourEnqueues - before).toBe(1)
})

test('a committed edit rebuilds its walls and junction neighbours together once nothing is dragged', async () => {
  const walls = await mountedRoom()
  const costly = {
    buildGeometry: (_wall: WallNode, geometry: THREE.BufferGeometry) => {
      now += 7
      return geometry
    },
  }
  // Learn each wall's build cost, as a session has by the time of an edit.
  for (const id of [walls.a.id, walls.b.id, walls.c.id]) useScene.getState().markDirty(id)
  for (let frame = 0; frame < 4; frame++) runWallBuildFrame(costly)
  useScene.getState().updateNode(walls.b.id, { thickness: 0.4 })
  useScene.getState().markDirty(walls.b.id)
  runWallBuildFrame(costly)
  // One frame, not one wall per frame: each settle frame also draws the whole scene.
  expect(useScene.getState().dirtyNodes.has(walls.b.id)).toBe(false)
  expect(getPendingWallRebuildCount()).toBe(0)
})
