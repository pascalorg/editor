/**
 * Scene material edits under the node batch, in the real frame pipeline: only the nodes an edit
 * can repaint behind their batch copy stand down. Sources are plain meshes registered by hand;
 * the clock is `performance.now`, stepped past the 180 ms quiet window that lets them rejoin.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ColumnNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import {
  flushAfterViewerFrame,
  resolveMaterialRef,
  SCENE_LAYER,
  useViewer,
} from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import type { ReactElement } from 'react'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { GeometrySystem } from '../../__tests__/harness'
import { columnBatchable, itemBatchable, staticBatchable } from './batchable'
import { getNodeBatchStats, NodeBatchSystem, resetNodeBatchState } from './system'

let now = 0
let restoreClock: () => void
let restoreRegistry: () => void
let restoreWindow: () => void
const originalViewer = useViewer.getState()
const originalScene = useScene.getState()
const mounted: Awaited<ReturnType<typeof create>>[] = []

beforeEach(() => {
  // The batch system reads `?perf` / `?disable` from the page URL.
  const window = Object.getOwnPropertyDescriptor(globalThis, 'window')
  globalThis.window = Object.assign(new EventTarget(), {
    location: { search: '' },
  }) as unknown as Window & typeof globalThis
  restoreWindow = () => {
    if (window) Object.defineProperty(globalThis, 'window', window)
    else Reflect.deleteProperty(globalThis, 'window')
  }
  now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  restoreClock = () => clock.mockRestore()
  restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._register({
    kind: 'item',
    schemaVersion: 1,
    capabilities: { batchable: itemBatchable },
  } as never)
  sceneRegistry.clear()
  useViewer.setState({
    shading: 'solid',
    textures: true,
    externalSelectedIds: [],
    previewSelectedIds: [],
    hoveredId: null,
    selection: { ...originalViewer.selection, selectedIds: [], levelId: null },
  })
})

afterEach(async () => {
  for (const renderer of mounted.splice(0)) await renderer.unmount()
  resetNodeBatchState()
  sceneRegistry.clear()
  useScene.setState(originalScene, true)
  useViewer.setState(originalViewer, true)
  restoreRegistry()
  restoreClock()
  restoreWindow()
})

/** Mounts the systems and returns one engine frame: every subscriber, then the after-frame work. */
async function mount(element: ReactElement) {
  const renderer = await create(element)
  mounted.push(renderer)
  return {
    frame: () =>
      act(async () => {
        await renderer.advanceFrames(1, 1 / 60)
        flushAfterViewerFrame()
      }),
  }
}

function level(children: string[] = []) {
  const node = LevelNode.parse({ id: 'level_test', children, height: 3 })
  const root = new Group()
  sceneRegistry.nodes.set(node.id, root)
  sceneRegistry.byType.level!.add(node.id)
  return { node, root }
}
const batches = (root: Group) => root.children.filter((child) => child.name === 'item-batch')
const batched = (mesh: Mesh) => !mesh.layers.isEnabled(SCENE_LAYER)

const paint = (id: string, color: string) => ({ id, name: id, material: { properties: { color } } })
/** Replaces one scene material through the document, as an edit in the material panel does. */
function repaint(id: string, color: string) {
  const untouched = { ...useScene.getState().materials } as Record<string, unknown>
  useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateSceneMaterial(id as never, paint(id, color) as never),
  )
  const materials = useScene.getState().materials as Record<string, unknown>
  for (const other of Object.keys(untouched)) {
    // The batch tells an edited material from its neighbours by identity.
    expect(materials[other] === untouched[other]).toBe(other !== id)
  }
}

/** Sources of one kind under the test level, each a registered group holding one shared-material mesh. */
function sources(
  kind: string,
  count: number,
  levelNode: AnyNode,
  root: Group,
  userData: Record<string, unknown> = {},
) {
  const material = new MeshBasicMaterial(),
    geometry = new BoxGeometry()
  const nodes: Record<string, AnyNode> = {}
  const meshes = Array.from({ length: count }, (_, i) => {
    const id = `${kind}_${Object.keys(userData).length}${i}`
    const placed = { id, parentId: levelNode.id, position: [i, 0, 0] }
    nodes[id] =
      kind === 'column'
        ? ColumnNode.parse(placed)
        : ({ ...placed, type: kind, visible: true, children: [], rotation: [0, 0, 0] } as never)
    const group = new Group()
    Object.assign(group.userData, userData)
    group.position.x = i
    const mesh = new Mesh(geometry, material)
    group.add(mesh)
    root.add(group)
    sceneRegistry.nodes.set(id, group)
    sceneRegistry.byType[kind]!.add(id)
    return mesh
  })
  return { nodes, meshes }
}

test('editing a scene material stands down the items whose model resolves it, and no other item', async () => {
  const { node: levelNode, root } = level()
  const onB = sources('item', 4, levelNode, root, {
    itemModelSettled: true,
    sceneMaterialIds: ['mat_b'],
  })
  useScene.setState({
    nodes: { [levelNode.id]: levelNode, ...onB.nodes },
    dirtyNodes: new Set(),
    materials: { mat_a: paint('mat_a', '#aa0000'), mat_b: paint('mat_b', '#0000aa') } as never,
  })
  const { frame } = await mount(<NodeBatchSystem />)
  await frame()
  now += 181
  await frame()
  expect(onB.meshes.every(batched)).toBe(true)
  const joined = getNodeBatchStats()
  expect(joined.nodes).toBe(4)

  repaint('mat_a', '#00aa00')
  await frame()
  now += 181
  await frame()
  expect(onB.meshes.every(batched)).toBe(true)
  expect(getNodeBatchStats()).toEqual(joined)

  repaint('mat_b', '#00aaaa')
  await frame()
  expect(onB.meshes.some(batched)).toBe(false)
  expect(getNodeBatchStats().releases).toBe(joined.releases + 4)
  now += 181
  await frame()
  expect(onB.meshes.every(batched)).toBe(true)
  expect(getNodeBatchStats().nodes).toBe(4)
})

test('a kind whose renderer swaps materials out of sight stands down on any scene material edit', async () => {
  registerNode({
    kind: 'column',
    elementBase: true,
    schemaVersion: 4,
    capabilities: { batchable: columnBatchable },
  } as never)
  const { node: levelNode, root } = level()
  const columns = sources('column', 3, levelNode, root)
  // An item whose renderer published nothing yet is as opaque as the columns.
  const unpublished = sources('item', 2, levelNode, root, { itemModelSettled: true })
  useScene.setState({
    nodes: { [levelNode.id]: levelNode, ...columns.nodes, ...unpublished.nodes },
    dirtyNodes: new Set(),
    materials: { mat_a: paint('mat_a', '#aa0000') } as never,
  })
  // The fixture supplies the finished column meshes itself.
  for (const id of Object.keys(columns.nodes)) useScene.getState().clearDirty(id as AnyNodeId)
  const { frame } = await mount(<NodeBatchSystem />)
  await frame()
  now += 181
  await frame()
  const all = [...columns.meshes, ...unpublished.meshes]
  expect(all.every(batched)).toBe(true)

  repaint('mat_a', '#00aa00')
  await frame()
  expect(all.some(batched)).toBe(false)
  now += 181
  await frame()
  expect(all.every(batched)).toBe(true)
})

test('a kind drawn by its geometry alone leaves its batch through the rebuild, on its own materials only', async () => {
  const box = new BoxGeometry()
  registerNode({
    kind: 'block',
    schemaVersion: 1,
    geometry: (node: { slots: { body: string } }, ctx: { materials: never }) =>
      new Group().add(new Mesh(box, resolveMaterialRef(node.slots.body, ctx.materials)!)),
    capabilities: { batchable: staticBatchable },
  } as never)
  const { node: levelNode, root } = level(['block_0', 'block_1', 'block_2'])
  const nodes: Record<string, AnyNode> = { [levelNode.id]: levelNode }
  const blocks = Array.from({ length: 3 }, (_, i) => {
    const id = `block_${i}`
    nodes[id] = {
      id,
      type: 'block',
      parentId: levelNode.id,
      visible: true,
      children: [],
      position: [i, 0, 0],
      rotation: [0, 0, 0],
      slots: { body: 'scene:mat_a' },
    } as never
    const group = new Group()
    root.add(group)
    sceneRegistry.nodes.set(id, group)
    sceneRegistry.byType.block!.add(id)
    return group
  })
  useScene.setState({
    nodes,
    dirtyNodes: new Set(levelNode.children as never[]),
    materials: { mat_a: paint('mat_a', '#aa0000'), mat_b: paint('mat_b', '#0000aa') } as never,
  })
  const { frame } = await mount(
    <>
      <GeometrySystem />
      <NodeBatchSystem />
    </>,
  )
  const drawn = () => blocks.map((group) => group.children[0] as Mesh)
  const settled = async () => {
    await frame()
    await frame()
    now += 181
    await frame()
  }
  await settled()
  expect(drawn().every(batched)).toBe(true)
  const joined = getNodeBatchStats()
  const red = drawn()[0]!.material

  repaint('mat_b', '#00aaaa')
  await settled()
  expect(getNodeBatchStats()).toEqual(joined)
  expect(drawn()[0]!.material).toBe(red)

  repaint('mat_a', '#00aa00')
  await frame()
  await frame()
  expect(getNodeBatchStats().releases).toBe(joined.releases + 3)
  now += 181
  await frame()
  expect(drawn().every(batched)).toBe(true)
  const green = drawn()[0]!.material as MeshBasicMaterial
  expect(green).not.toBe(red)
  expect(batches(root).map((batch) => (batch as Mesh).material)).toEqual([green])
  box.dispose()
})
