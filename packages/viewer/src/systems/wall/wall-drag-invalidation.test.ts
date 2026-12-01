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
import {
  advanceShadowFrame,
  markCachedShadows,
  requestShadowUpdate,
  SHADOW_SETTLE_FRAMES,
} from '../../lib/shadow-cache'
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
  const corners: Array<[number, number]> = [
    [0, 0],
    [6, 0],
    [6, 6],
    [0, 6],
  ]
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

  // Lights redraw their cached maps from the same signals lights.tsx subscribes to.
  const stopShadowSignals = [
    useScene.subscribe(requestShadowUpdate),
    useLiveNodeOverrides.subscribe(requestShadowUpdate),
  ]
  const light = new THREE.DirectionalLight()
  const shadow = light.shadow
  shadow.autoUpdate = false
  const drawFrame = () => {
    shadow.needsUpdate = false
    markCachedShadows([light], false)
    const drew = shadow.needsUpdate
    advanceShadowFrame()
    return drew
  }
  drawFrame()

  try {
    for (let tick = 1; tick <= 5; tick++) {
      rebuilt.length = 0
      marks.length = 0
      now += 16
      // The move tool's preview: the carried wall and the linked ends of its junction
      // neighbours as overrides, each marked dirty.
      const x = 6 + tick * 0.1
      const preview: Array<[WallNode, Record<string, unknown>]> = [
        [walls.b, { start: [x, 0], end: [x, 6] }],
        [walls.a, { end: [x, 0] }],
        [walls.c, { start: [x, 6] }],
      ]
      useLiveNodeOverrides.getState().setMany(preview.map(([wall, patch]) => [wall.id, patch]))
      for (const [wall] of preview) useScene.getState().markDirty(wall.id)
      requestShadowUpdate()
      runWallBuildFrame()
      // No opening or far wall is marked, by the tool or by the rebuild.
      expect(marks.sort()).toEqual(['a', 'b', 'c'])
      expect(rebuilt.sort()).toEqual(['a', 'b', 'c'])
      expect(drawFrame()).toBe(true)
    }
    expect(getPendingWallRebuildCount()).toBe(1)

    // Release: once the drag goes quiet the wall across the moved corners rebuilds, once.
    rebuilt.length = 0
    marks.length = 0
    now += 200
    runWallBuildFrame()
    runWallBuildFrame()
    expect(rebuilt).toEqual(['d'])
    expect(marks).toEqual([])
    expect(getPendingWallRebuildCount()).toBe(0)

    // Cached maps stop redrawing a few frames after the last signal.
    const draws = Array.from({ length: SHADOW_SETTLE_FRAMES + 3 }, drawFrame)
    expect(draws.filter(Boolean).length).toBeLessThanOrEqual(SHADOW_SETTLE_FRAMES)
    expect(draws.at(-1)).toBe(false)
  } finally {
    stopRebuilds()
    for (const stop of stopShadowSignals) stop()
    dirty.add = add
  }
})
