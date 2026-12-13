import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { sceneRegistry, useLiveNodeOverrides, useScene } from '@pascal-app/core'
import * as viewerExports from '@pascal-app/viewer'
import { notifyUserEditCommitted, SCENE_LAYER, useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import {
  BufferGeometry,
  Float32BufferAttribute,
  type Material,
  Mesh,
  MeshBasicMaterial,
  Object3D,
} from 'three'
import { revealAllBatchedHolds } from '../shared/node-batch/candidates'
import { setWallMaterialsResolver } from './materials-resolver'
import {
  collectTintedWalls,
  collectWallBatchCandidates,
  holdBatchedWallsAfterCapture,
  revealBatchedWallsForCapture,
  runBatchFrame,
  WallBatchSystem,
} from './wall-batch-system'

let nowMs = 0
const wakeRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
const runFrame = (_state?: unknown, _delta?: number) => runBatchFrame(() => undefined, wakeRef)

const performanceNow = spyOn(performance, 'now').mockImplementation(() => nowMs)

const registeredIds: string[] = []
const originalViewer = useViewer.getState()

afterEach(() => {
  useViewer.setState({ wallMode: 'down' } as never)
  runFrame()
  for (const id of registeredIds.splice(0)) {
    const object = sceneRegistry.nodes.get(id)
    if (!(object instanceof Mesh)) continue
    object.geometry.dispose()
    const materials = Array.isArray(object.material) ? object.material : [object.material]
    for (const material of materials) material?.dispose()
  }
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() } as never)
  useViewer.setState(originalViewer, true)
})

afterAll(() => {
  performanceNow.mockRestore()
})

function registerWall(id: string, material: Material = new MeshBasicMaterial()) {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3))
  const mesh = new Mesh(geometry, [material])
  sceneRegistry.nodes.set(id, mesh)
  sceneRegistry.byType.wall.add(id)
  registeredIds.push(id)
  return mesh
}

function setupBatchedLevel(count = 8) {
  const root = new Object3D()
  const material = new MeshBasicMaterial()
  const wallIds = Array.from({ length: count }, (_, index) => `wall_${index}`)
  const walls = wallIds.map((id) => registerWall(id, material))
  for (const wall of walls) root.add(wall)
  sceneRegistry.nodes.set('level', root)
  sceneRegistry.byType.level.add('level')
  registeredIds.push('level')

  useScene.setState({
    nodes: {
      level: { id: 'level', type: 'level', children: wallIds },
      ...Object.fromEntries(
        wallIds.map((id) => [id, { id, type: 'wall', parentId: 'level', visible: true }]),
      ),
    },
    rootNodeIds: ['level'],
    dirtyNodes: new Set(),
  } as never)
  const selection = useViewer.getState().selection
  useViewer.setState({
    wallMode: 'cutaway',
    selection: { ...selection, selectedIds: [] },
    previewSelectedIds: [],
    hoveredId: null,
  } as never)

  nowMs = 0
  runFrame({} as never, 0)
  nowMs = 181
  runFrame({} as never, 0)

  const batch = root.children.find((child) => child.name === 'wall-batch') as Mesh | undefined
  if (!batch) throw new Error('wall batch expected')
  expect(batch.userData.shadowBoundsSource).toBe(false)
  return { batch, root, runFrame, walls }
}

describe('collectWallBatchCandidates', () => {
  test('keeps tinted walls out when a stale level is re-sewn', () => {
    const wallIds = Array.from({ length: 10 }, (_, index) => `wall_${index}`)
    for (const id of wallIds) registerWall(id)

    useScene.setState({
      nodes: {
        level: { id: 'level', type: 'level', children: wallIds },
        ...Object.fromEntries(
          wallIds.map((id) => [id, { id, type: 'wall', parentId: 'level', visible: true }]),
        ),
      },
      rootNodeIds: ['level'],
    } as never)

    const tinted = new Set(wallIds.slice(0, 8))
    const candidates = [...collectWallBatchCandidates('level', tinted).values()].flat()

    expect(candidates.map((candidate) => candidate.nodeId)).toEqual(wallIds.slice(8))
  })

  test('keeps walls stamped hidden out of a batch', () => {
    registerWall('wall_hidden')
    const mesh = sceneRegistry.nodes.get('wall_hidden') as Mesh
    mesh.userData.wallHidden = true

    useScene.setState({
      nodes: {
        level: { id: 'level', type: 'level', children: ['wall_hidden'] },
        wall_hidden: {
          id: 'wall_hidden',
          type: 'wall',
          parentId: 'level',
          visible: true,
        },
      },
      rootNodeIds: ['level'],
    } as never)

    expect(collectWallBatchCandidates('level').size).toBe(0)
  })
})

describe('collectTintedWalls', () => {
  // Regression: hover feedback for a wall is an outline, and the outline node
  // renders through the main camera — which never sees a sewn wall. A hovered
  // wall has to leave its batch or hovering it lights up nothing, in select
  // mode and in paint mode alike.
  const wallIds = new Set(['wall_a', 'wall_b'])

  test.each(['default', 'paint-ready', 'paint-disabled', 'delete'])(
    'a %s hover takes the wall out of its batch',
    (hoverHighlightMode) => {
      useViewer.setState({ hoverHighlightMode, hoveredId: 'wall_a' } as never)

      expect([...collectTintedWalls(wallIds)]).toEqual(['wall_a'])
    },
  )

  test('a hover over a non-wall node tints nothing', () => {
    useViewer.setState({ hoverHighlightMode: 'default', hoveredId: 'slab_a' } as never)

    expect([...collectTintedWalls(wallIds)]).toEqual([])
  })
})

describe('WallBatchSystem cutaway releases', () => {
  test('releases a batched wall on the frame its wallHidden stamp appears', () => {
    const { batch, runFrame, walls } = setupBatchedLevel()
    const wall = walls[0]!
    wall.userData.wallHidden = true

    nowMs = 200
    runFrame({} as never, 0)

    expect(wall.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(batch.geometry.groups[0]?.count).toBe(21)
  })

  test('does not count hidden walls toward the settled re-merge threshold', () => {
    const { batch, root, runFrame, walls } = setupBatchedLevel()
    for (const wall of walls) wall.userData.wallHidden = true

    nowMs = 200
    runFrame({} as never, 0)
    nowMs = 381
    runFrame({} as never, 0)

    expect(root.children.find((child) => child.name === 'wall-batch')).toBe(batch)
    expect(walls.every((wall) => wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
  })

  test('re-sews released walls that become visible before settlement', () => {
    const { batch, root, runFrame, walls } = setupBatchedLevel()
    for (const wall of walls) wall.userData.wallHidden = true

    nowMs = 200
    runFrame({} as never, 0)
    for (const wall of walls) wall.userData.wallHidden = false
    nowMs = 201
    runFrame({} as never, 0)
    nowMs = 381
    runFrame({} as never, 0)

    expect(root.children.find((child) => child.name === 'wall-batch')).not.toBe(batch)
    expect(walls.every((wall) => !wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
  })

  test('re-sews a settled level once its hidden walls become visible again', () => {
    const { root, runFrame, walls } = setupBatchedLevel()
    for (const wall of walls) wall.userData.wallHidden = true

    nowMs = 200
    runFrame({} as never, 0)
    nowMs = 381
    runFrame({} as never, 0)
    expect(walls.every((wall) => wall.layers.isEnabled(SCENE_LAYER))).toBe(true)

    for (const wall of walls) wall.userData.wallHidden = false
    nowMs = 400
    runFrame({} as never, 0)
    nowMs = 581
    runFrame({} as never, 0)

    expect(root.children.some((child) => child.name === 'wall-batch')).toBe(true)
    expect(walls.every((wall) => !wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
  })

  test('a hovered wall does not hold the settle window open', () => {
    const { root, runFrame, walls } = setupBatchedLevel(9)
    for (const wall of walls) wall.userData.wallHidden = true
    nowMs = 200
    runFrame({} as never, 0)
    for (const wall of walls) wall.userData.wallHidden = false
    useViewer.setState({ hoveredId: 'wall_0' } as never)

    nowMs = 400
    runFrame({} as never, 0)
    nowMs = 581
    runFrame({} as never, 0)
    nowMs = 762
    runFrame({} as never, 0)

    expect(root.children.some((child) => child.name === 'wall-batch')).toBe(true)
    expect(walls.slice(1).every((wall) => !wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
    expect(walls[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  })
})

describe('WallBatchSystem capture holds', () => {
  test("the node batch's reveal sweep leaves batched walls held", () => {
    const { walls } = setupBatchedLevel()
    revealAllBatchedHolds()
    expect(walls.every((wall) => !wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
  })

  test('sources come back for a capture and go under again after it', () => {
    const { walls } = setupBatchedLevel()
    revealBatchedWallsForCapture()
    expect(walls.every((wall) => wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
    holdBatchedWallsAfterCapture()
    expect(walls.every((wall) => !wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
  })
})

test('merged wall batches are stripped from GLB exports', () => {
  const { batch } = setupBatchedLevel()
  expect(batch.userData.pascalExport).toBe('strip')
})

test('a host resolver swap re-sews a batched level from the new materials', () => {
  const { batch, root, walls } = setupBatchedLevel()
  const restyled = new MeshBasicMaterial()
  try {
    // The swap re-renders each wall's cutout with the new set; the merged mesh
    // still holds the old one until the level is sewn again.
    setWallMaterialsResolver(viewerExports.getMaterialsForWall)
    for (const wall of walls) wall.material = [restyled]
    nowMs = 200
    runFrame()
    nowMs = 381
    runFrame()

    const sewn = root.children.find((child) => child.name === 'wall-batch') as Mesh | undefined
    expect(sewn).toBeDefined()
    expect(sewn).not.toBe(batch)
    expect([sewn!.material].flat()).toContain(restyled)
  } finally {
    setWallMaterialsResolver(null)
    restyled.dispose()
  }
})

test('wall batches keep waiting for pending neighbours even after the dirty census is clean', () => {
  const { root, walls } = setupBatchedLevel()
  let pending = 1
  const queue = spyOn(viewerExports, 'getPendingWallRebuildCount').mockImplementation(() => pending)
  try {
    useViewer.setState({ wallMode: 'down' })
    runFrame()
    useViewer.setState({ wallMode: 'up' })
    nowMs = 200
    runFrame()
    nowMs = 500
    runFrame()
    expect(useScene.getState().dirtyNodes.size).toBe(0)
    expect(walls.every((wall) => wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
    pending = 0
    nowMs += 181
    runFrame()
    expect(root.children.some((child) => child.name === 'wall-batch')).toBe(true)
    expect(walls.every((wall) => !wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
  } finally {
    queue.mockRestore()
  }
})

test('wall batches retain the drag quiet window and rejoin after an isolated user commit', () => {
  const { root, walls } = setupBatchedLevel()
  useLiveNodeOverrides.getState().set('wall_0', { height: 4 } as never)
  try {
    useViewer.setState({ wallMode: 'down' })
    runFrame()
    useViewer.setState({ wallMode: 'up' })
    runFrame()
    nowMs += 16
    runFrame()
    expect(walls.every((wall) => wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
    useLiveNodeOverrides.getState().clearAll()
    useScene.getState().dirtyNodes.clear()
    nowMs += 2000
    notifyUserEditCommitted()
    nowMs += 181
    notifyUserEditCommitted()
    nowMs += 16
    runFrame()
    nowMs += 16
    runFrame()
    expect(root.children.some((child) => child.name === 'wall-batch')).toBe(true)
    expect(walls.every((wall) => !wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
  } finally {
    useLiveNodeOverrides.getState().clearAll()
  }
})

test('walls still rising stay out of the merge; their level merges once the rise ends', () => {
  const rising = new Set(Array.from({ length: 8 }, (_, index) => `wall_${index}`))
  const revealing = spyOn(viewerExports, 'isNodeRevealing').mockImplementation((id) =>
    rising.has(id),
  )
  try {
    // An agent's new floor: every wall is new, dirty and rising.
    const root = new Object3D()
    const material = new MeshBasicMaterial()
    const walls = [...rising].map((id) => registerWall(id, material))
    for (const wall of walls) root.add(wall)
    sceneRegistry.nodes.set('level', root)
    sceneRegistry.byType.level.add('level')
    registeredIds.push('level')
    useScene.setState({
      nodes: {
        level: { id: 'level', type: 'level', children: [...rising] },
        ...Object.fromEntries(
          [...rising].map((id) => [id, { id, type: 'wall', parentId: 'level', visible: true }]),
        ),
      },
      rootNodeIds: ['level'],
      dirtyNodes: new Set(rising),
    } as never)
    useViewer.setState({ wallMode: 'up' } as never)
    nowMs = 1000
    runFrame()
    useScene.setState({ dirtyNodes: new Set() } as never)
    nowMs = 1200
    runFrame()
    nowMs = 1400
    runFrame()

    expect(root.children.some((child) => child.name === 'wall-batch')).toBe(false)
    expect(walls.every((wall) => wall.layers.isEnabled(SCENE_LAYER))).toBe(true)

    rising.clear()
    nowMs = 1600
    runFrame()

    expect(root.children.filter((child) => child.name === 'wall-batch')).toHaveLength(1)
    expect(walls.every((wall) => !wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
  } finally {
    revealing.mockRestore()
  }
})

test('batched walls whose reverse play begins draw themselves again, and the level does not re-merge under them', () => {
  const { root, walls } = setupBatchedLevel()
  expect(walls.every((wall) => !wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
  const going = new Set<string>()
  const revealing = spyOn(viewerExports, 'isNodeRevealing').mockImplementation((id) =>
    going.has(id),
  )
  try {
    going.add('wall_0')
    going.add('wall_1')
    nowMs = 300
    runFrame()
    // The merged mesh draws them whole whatever pose their own meshes are given.
    expect(walls[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(walls[1]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(walls[2]!.layers.isEnabled(SCENE_LAYER)).toBe(false)

    nowMs = 600
    runFrame()
    nowMs = 900
    runFrame()
    expect(root.children.filter((child) => child.name === 'wall-batch')).toHaveLength(1)
    expect(walls[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(walls[1]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  } finally {
    revealing.mockRestore()
  }
})

test('family activation hands walls back before the next viewport draw', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { search: '' } },
  })
  useViewer.setState({ xrayFamily: null, walkthroughMode: false })
  const { root, batch, walls } = setupBatchedLevel()
  const renderer = await create(createElement(WallBatchSystem))
  try {
    expect(batch.parent).toBe(root)
    await act(async () => useViewer.getState().setXrayFamily('items'))
    expect(batch.parent).toBeNull()
    expect(walls.every((wall) => wall.layers.isEnabled(SCENE_LAYER))).toBe(true)
    await act(async () => useViewer.getState().setXrayFamily(null))
    runFrame()
    nowMs += 181
    runFrame()
    expect(root.children.some((object) => object.name === 'wall-batch')).toBe(true)
  } finally {
    await renderer.unmount()
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('deferred dirty walls whose rebuild changes nothing stay batched and do not re-merge the floor', () => {
  const { batch, root, walls } = setupBatchedLevel(10)
  let rebuilt: string[] = []
  const drain = spyOn(viewerExports, 'drainRebuiltWalls').mockImplementation((into) => {
    for (const id of rebuilt) into.add(id)
    rebuilt = []
  })
  try {
    // Nine deferred dirty walls (above the batch minimum) stay batched while pending rebuild.
    const nine = walls.slice(0, 9).map((_, index) => `wall_${index}`)
    useScene.setState({ dirtyNodes: new Set(nine) } as never)
    nowMs = 300
    runFrame()
    expect(walls.some((wall) => wall.layers.isEnabled(SCENE_LAYER))).toBe(false)
    // All nine rebuild but only wall_0 changed: only it leaves the batch; the floor batch stays.
    useScene.setState({ dirtyNodes: new Set() } as never)
    walls[0]!.position.set(1, 0, 0)
    rebuilt = nine
    nowMs = 320
    runFrame()
    const released = walls.map((wall) => wall.layers.isEnabled(SCENE_LAYER))
    expect(released).toEqual(walls.map((_, i) => i === 0))
    nowMs = 520
    runFrame()
    expect(root.children.find((child) => child.name === 'wall-batch')).toBe(batch)
  } finally {
    drain.mockRestore()
  }
})

test('drained wall batches cancel the actual scheduled wake', () => {
  setupBatchedLevel()
  const timer = setTimeout(() => {}, 10_000)
  wakeRef.current = timer
  const clear = spyOn(globalThis, 'clearTimeout')
  try {
    runFrame()
    expect(clear).toHaveBeenCalledWith(timer)
    expect(wakeRef.current).toBeNull()
  } finally {
    clear.mockRestore()
    clearTimeout(timer)
  }
})
