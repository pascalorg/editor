import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { type AnyNodeId, ColumnNode, nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
import { SCENE_LAYER, useViewer } from '@pascal-app/viewer'
import {
  type BufferGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Texture,
} from 'three'
import { FrameWorkBudget } from '../../../../viewer/dist/engine/frame-work-budget'
import { Residency } from '../../../../viewer/dist/engine/residency'
import { fakeRenderer, mappedShape, shape } from './__fixtures__/fake-renderer'
import { columnBatchable } from './batchable'
import { MOVING_BYTES, RESTING_BYTES } from './paced-join'
import { releaseFromBatch } from './release'
import {
  getNodeBatchStats,
  resetNodeBatchState,
  runBatchFrame,
  subscribeBatchInteractions,
} from './system'

let now = 0
let restore: Array<() => void> = []
const wakeRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
const originalViewer = useViewer.getState()
const originalScene = useScene.getState()

beforeEach(() => {
  now = 1000
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._register({
    kind: 'column',
    elementBase: true,
    schemaVersion: 4,
    capabilities: { batchable: columnBatchable },
  } as never)
  sceneRegistry.clear()
  resetNodeBatchState()
  useViewer.setState({
    selection: { ...originalViewer.selection, selectedIds: [], levelId: null },
    previewSelectedIds: [],
    externalSelectedIds: [],
    hoveredId: null,
    levelMode: 'stacked',
  } as never)
  const unsubscribe = subscribeBatchInteractions(() => {})
  restore = [() => clock.mockRestore(), restoreRegistry, unsubscribe]
})

afterEach(() => {
  resetNodeBatchState()
  for (const undo of restore) undo()
  if (wakeRef.current) clearTimeout(wakeRef.current)
  wakeRef.current = null
  sceneRegistry.clear()
  useScene.setState(originalScene)
  useViewer.setState(originalViewer)
})

/** The fixtures register finished meshes: nothing here builds the elements the store marked. */
function markBuilt() {
  const { nodes, clearDirty } = useScene.getState()
  for (const id of Object.keys(nodes)) clearDirty(id as AnyNodeId)
}

/** One floor of `count` columns, 0.7 MB each, in two materials: about 8 MB of batches for 12. */
function fixture(count = 12, vertices = 24_000, make = shape) {
  const root = new Group()
  const [map, normalMap, aoMap] = Array.from({ length: 3 }, () => new Texture())
  aoMap!.channel = 1
  const maps = make === shape ? {} : { map, normalMap, aoMap, vertexColors: true }
  const materials = [new MeshStandardMaterial(maps), new MeshStandardMaterial(maps)]
  const ids = Array.from({ length: count }, (_, i) => `column_${i}`)
  const mount = (i: number, geometry: BufferGeometry = make(vertices, i)) => {
    sceneRegistry.nodes.get(ids[i]!)?.removeFromParent()
    const mesh = new Mesh(geometry, materials[i % 2])
    root.add(mesh)
    sceneRegistry.nodes.set(ids[i]!, mesh)
    sceneRegistry.byType.column!.add(ids[i]!)
  }
  sceneRegistry.nodes.set('level_a', root)
  sceneRegistry.byType.level!.add('level_a')
  for (const i of ids.keys()) mount(i)
  const building = { id: 'building_a', type: 'building', children: ['level_a'] }
  const level = { id: 'level_a', type: 'level', level: 0, parentId: building.id, children: ids }
  useScene.setState({
    nodes: Object.fromEntries([
      [building.id, building],
      [level.id, level],
      ...ids.map((id) => [id, ColumnNode.parse({ id, parentId: level.id })]),
    ]),
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    materials: {},
    hydrationToken: null,
    hydrationId: null,
  } as never)
  markBuilt()

  const camera = new PerspectiveCamera()
  const renderer = fakeRenderer()
  const frameBudget = new FrameWorkBudget(() => now)
  const residency = new Residency({ epoch: 'pacing', sequence: 1, generation: 1 })
  const batches = () => root.children.filter((c) => c.userData.nodeBatch && c.visible) as Mesh[]
  /** What each node is drawn by: 1 is right, 0 is a hole and 2 is drawn twice. */
  const draws = () => {
    const packed = batches().flatMap(({ userData }) => userData.templateNodeIds as string[])
    return ids.map((id) => {
      const loose = sceneRegistry.nodes.get(id)!.layers.isEnabled(SCENE_LAYER) ? 1 : 0
      return loose + packed.filter((other) => other === id).length
    })
  }
  /** The viewport draws first, then the batch pass runs. Returns the bytes both of them copied. */
  const frame = (ms = 16, moving = false) => {
    now += ms
    if (moving) camera.position.x += 1
    camera.updateMatrixWorld()
    frameBudget.beginFrame({
      epoch: residency.epoch,
      deadline: now + 100,
      moving,
      capture: false,
      pass: 'beauty',
      viewMatrix: camera.matrixWorldInverse.elements,
      projectionMatrix: camera.projectionMatrix.elements,
      projection: 'perspective',
      clipping: [camera.near, camera.far],
      viewport: { width: 800, height: 600, dpr: 1 },
    })
    expect(new Set(draws())).toEqual(new Set([1]))
    for (const mesh of batches()) renderer.draw(mesh)
    runBatchFrame(() => {}, wakeRef, camera, { frameBudget, residency }, renderer)
    return renderer.take()
  }
  const joined = () => getNodeBatchStats().nodes
  /** Runs frames until every node is batched and nothing is scheduled. */
  const settle = (ms = 16) => {
    const bytes: number[] = []
    while (bytes.length < 200) {
      bytes.push(frame(ms))
      // One more frame draws what the last one published.
      if (joined() === count && !wakeRef.current) return [...bytes, frame(ms)]
    }
    throw new Error('the floor never settled')
  }
  /** Runs frames until a wave has copied something that it has not published. */
  const inFlight = () => {
    for (let i = 0; i < 60; i++) if (frame() && !joined()) return
    throw new Error('no wave started')
  }
  return { ids, mount, frame, settle, inFlight, joined, batches, draws }
}

test('a floor joins over many frames, each within its share, and every node is drawn once throughout', () => {
  const { settle, batches, draws } = fixture()
  const bytes = settle()
  expect(bytes.reduce((a, b) => a + b, 0)).toBeGreaterThan(7 * 1024 ** 2)
  expect(Math.max(...bytes)).toBeLessThanOrEqual(RESTING_BYTES)
  expect(batches()).toHaveLength(2)
  expect(new Set(draws())).toEqual(new Set([1]))
})

test('a wave in flight always has another frame coming', () => {
  const { inFlight, frame, joined } = fixture()
  inFlight()
  while (!joined()) {
    expect(wakeRef.current).not.toBeNull()
    frame()
  }
  resetNodeBatchState()
  inFlight()
  frame(16, true)
  expect(wakeRef.current).not.toBeNull()
})

test('a moving camera publishes nothing and copies at most its smaller share', () => {
  const { inFlight, frame, joined, settle } = fixture()
  inFlight()
  // Buffers of 1.7 MB: larger than this share, so they wait for the camera to rest.
  for (let i = 0; i < 20; i++) {
    expect(frame(16, true)).toBeLessThanOrEqual(MOVING_BYTES)
    expect(joined()).toBe(0)
  }
  settle()
  expect(joined()).toBe(12)
})

test('nodes released while their wave is in flight keep drawing, and join later', () => {
  const { ids, mount, inFlight, settle, draws, joined } = fixture()
  inFlight()
  // A tier swap: new meshes under the same node.
  mount(0)
  releaseFromBatch(ids[0]!)
  expect(new Set(draws())).toEqual(new Set([1]))
  settle()
  expect(joined()).toBe(12)
})

test('changing how levels are shown drops the wave without a gap', () => {
  const { inFlight, settle, joined, draws } = fixture()
  inFlight()
  useViewer.setState({ levelMode: 'solo' })
  settle()
  expect(joined()).toBe(12)
  expect(new Set(draws())).toEqual(new Set([1]))
})

test('remounting a settled floor with the same shapes copies no vertex and rebuilds nothing', () => {
  const { ids, mount, settle } = fixture()
  settle()
  const before = getNodeBatchStats()
  for (let round = 0; round < 3; round++) {
    for (const [i, id] of ids.entries()) {
      mount(i)
      releaseFromBatch(id)
    }
    settle()
  }
  const after = getNodeBatchStats()
  expect(after.overflowRebuilds).toBe(before.overflowRebuilds)
  expect(after.geometryBytesCopied).toBe(before.geometryBytesCopied)
})

test('slow frames do not count as quiet: models that trickle in join as one wave', () => {
  const { ids, mount, frame, settle, joined } = fixture()
  settle()
  const { joins } = getNodeBatchStats()
  // At 300 ms a frame, every gap between two arrivals is longer than the settle window.
  for (const [i, id] of ids.slice(0, 5).entries()) {
    mount(i)
    releaseFromBatch(id)
    frame(300)
    frame(300)
  }
  expect(getNodeBatchStats().joins).toBe(joins)
  expect(joined()).toBe(7)
  settle(300)
  expect(getNodeBatchStats().joins).toBe(joins + 5)
})

test('every attribute that a mapped material reads is copied before the draw', () => {
  const { settle } = fixture(12, 12_000, mappedShape)
  const bytes = settle()
  expect(bytes.reduce((a, b) => a + b, 0)).toBeGreaterThan(9 * 1024 ** 2)
  expect(Math.max(...bytes)).toBeLessThanOrEqual(RESTING_BYTES)
})

test.each([
  ['nodes with another shape of the same size, on the same meshes,', 24_000, false],
  // Its buffers grow, and three creates each of them whole: they must be smaller than a share.
  ['nodes with another shape on new meshes', 9000, true],
])('a drawn batch that takes %s back copies its share per frame', (_, vertices, remounted) => {
  const { ids, mount, frame, settle, joined } = fixture(24, vertices)
  settle()
  const half = ids.slice(0, 12)
  for (const [i, id] of half.entries()) {
    const geometry = shape(vertices, i + 50)
    if (remounted) mount(i, geometry)
    else (sceneRegistry.nodes.get(id) as Mesh).geometry = geometry
    releaseFromBatch(id)
  }
  frame()
  const { geometryBytesCopied } = getNodeBatchStats()
  const bytes: number[] = []
  for (let i = 0; i < 100 && joined() < 24; i++) {
    // The camera moves on every third frame.
    const moving = i > 30 && i % 3 === 0
    bytes.push(frame(16, moving))
    expect(bytes.at(-1)).toBeLessThanOrEqual(moving ? MOVING_BYTES : RESTING_BYTES)
  }
  expect(joined()).toBe(24)
  expect(frame()).toBeLessThanOrEqual(RESTING_BYTES)
  expect(getNodeBatchStats().geometryBytesCopied).toBeGreaterThan(geometryBytesCopied)
})

test('a node deleted and restored while its wave is in flight joins with its new mesh', () => {
  const { ids, mount, frame, inFlight, settle, joined } = fixture()
  inFlight()
  const { nodes } = useScene.getState()
  const { [ids[0] as AnyNodeId]: _deleted, ...rest } = nodes
  useScene.setState({ nodes: rest })
  markBuilt()
  frame()
  mount(0, shape(24_000, 99))
  useScene.setState({ nodes: { ...nodes } })
  markBuilt()
  settle()
  expect(joined()).toBe(12)
})

test('multiple small levels finish within the same resting frame budget instead of burning 1 frame per level', () => {
  const material = new MeshStandardMaterial()
  const levelIds = ['level_0', 'level_1', 'level_2', 'level_3']
  const nodes: Record<string, unknown> = {
    building_m: { id: 'building_m', type: 'building', children: levelIds },
  }
  for (const [li, levelId] of levelIds.entries()) {
    const root = new Group()
    sceneRegistry.nodes.set(levelId, root)
    sceneRegistry.byType.level!.add(levelId)
    const ids = Array.from({ length: 4 }, (_, ci) => `column_${li}_${ci}`)
    for (const [ci, id] of ids.entries()) {
      const mesh = new Mesh(shape(600, li * 10 + ci), material)
      root.add(mesh)
      sceneRegistry.nodes.set(id, mesh)
      sceneRegistry.byType.column!.add(id)
      nodes[id] = ColumnNode.parse({ id, parentId: levelId })
    }
    nodes[levelId] = {
      id: levelId,
      type: 'level',
      level: li,
      parentId: 'building_m',
      children: ids,
    }
  }
  useScene.setState({
    nodes,
    rootNodeIds: ['building_m'],
    dirtyNodes: new Set(),
    materials: {},
    hydrationToken: null,
    hydrationId: null,
  } as never)
  markBuilt()

  const camera = new PerspectiveCamera()
  const renderer = fakeRenderer()
  const frameBudget = new FrameWorkBudget(() => now)
  const residency = new Residency({ epoch: 'multi', sequence: 1, generation: 1 })
  const tick = (ms = 80) => {
    now += ms
    camera.updateMatrixWorld()
    frameBudget.beginFrame({
      epoch: residency.epoch,
      deadline: now + 100,
      moving: false,
      capture: false,
      pass: 'beauty',
      viewMatrix: camera.matrixWorldInverse.elements,
      projectionMatrix: camera.projectionMatrix.elements,
      projection: 'perspective',
      clipping: [camera.near, camera.far],
      viewport: { width: 800, height: 600, dpr: 1 },
    })
    runBatchFrame(() => {}, wakeRef, camera, { frameBudget, residency }, renderer)
    return renderer.take()
  }

  // First frame records the initial diff; 3 quiet frames satisfy QUIET_FRAMES + settle window.
  tick(80)
  tick(80)
  tick(80)
  const bytes = tick(80)
  // All 4 tiny levels (~16 nodes total, << 2 MiB) should complete in this single resting frame.
  expect(getNodeBatchStats().nodes).toBe(16)
  expect(bytes).toBeLessThanOrEqual(RESTING_BYTES)
  expect(wakeRef.current).toBeNull()
})
