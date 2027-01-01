/**
 * The node batch inside the real frame pipeline: the viewer systems that rebuild or re-elevate a
 * node run in the same R3F frames as the batch, and the material cache can be cleared under it.
 * Sources are plain meshes registered by hand; the clock is `performance.now`, stepped past the
 * 180 ms quiet window that lets released nodes rejoin.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  ColumnNode,
  DoorNode,
  elementBaseKind,
  emitter,
  getMaterialPresetByRef,
  itemClipRegistry,
  LevelNode,
  MATERIAL_CATALOG,
  nodeRegistry,
  registerLibraryMaterials,
  registerNode,
  SiteNode,
  SlabNode,
  sceneRegistry,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { exportSceneToGlb, SelectionManager } from '@pascal-app/editor'
import {
  acquireLod0Lock,
  CeilingSystem,
  clearMaterialCache,
  disposeObject3DResources,
  FloorElevationSystem,
  flushAfterViewerFrame,
  lod0Locked,
  resolveSlotDefaultMaterial,
  SCENE_LAYER,
  useViewer,
} from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import type { ReactElement } from 'react'
import { BoxGeometry, BufferGeometry, Group, type Material, Mesh, MeshBasicMaterial } from 'three'
import { GeometrySystem } from '../../__tests__/harness'
import { buildSlabGeometry } from '../../slab/geometry'
import { slabPaint } from '../../slab/paint'
import { columnBatchable, doorBatchable, itemBatchable, surfaceBatchable } from './batchable'
import { collectBatchCandidate } from './candidates'
import { NodeBatchSystem, resetNodeBatchState } from './system'

let now = 0
let restoreClock: () => void
let restoreRegistry: () => void
const originalViewer = useViewer.getState()
const originalScene = useScene.getState()
const mounted: Awaited<ReturnType<typeof create>>[] = []

let restoreWindow: () => void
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
  for (const [kind, batchable] of [
    ['ceiling', surfaceBatchable],
    ['slab', surfaceBatchable],
    ['item', itemBatchable],
  ] as const)
    nodeRegistry._register({
      kind,
      elementBase: !!elementBaseKind(kind),
      schemaVersion: elementBaseKind(kind)?.version ?? 1,
      capabilities: { batchable },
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
  useLiveTransforms.getState().clearAll()
  useScene.setState(originalScene, true)
  useViewer.setState(originalViewer, true)
  restoreRegistry()
  restoreClock()
  restoreWindow()
})

async function mount(element: ReactElement) {
  const renderer = await create(element)
  mounted.push(renderer)
  // One engine frame: every subscriber in priority order, then the after-frame work.
  const frame = () =>
    act(async () => {
      await renderer.advanceFrames(1, 1 / 60)
      flushAfterViewerFrame()
    })
  return {
    frame,
    /** Two frames 181 ms apart: past the quiet window, so released sources rejoin. */
    async settle() {
      await frame()
      now += 181
      await frame()
    },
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
function onDispose(material: Material) {
  let disposed = 0
  material.addEventListener('dispose', () => disposed++)
  return () => disposed
}

test('slab top, side and skirt are collected with shared defaults; a transparent side keeps its own draw', () => {
  const { node: levelNode, root } = level()
  const site = SiteNode.parse({ id: 'site_test', children: ['building_test'] })
  const building = BuildingNode.parse({
    id: 'building_test',
    parentId: site.id,
    children: [levelNode.id],
  })
  levelNode.parentId = building.id
  const nodes: Record<string, AnyNode> = {
    [site.id]: site,
    [building.id]: building,
    [levelNode.id]: levelNode,
  }
  const ctx = {
    parent: levelNode,
    children: [],
    siblings: [],
    resolve: (id: string) => nodes[id],
  } as never
  const slab = SlabNode.parse({
    id: 'slab_test',
    parentId: levelNode.id,
    elevation: 0.8,
    thickness: 0.2,
    fillToTerrain: true,
    polygon: [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ],
  })
  const first = buildSlabGeometry(slab, ctx, 'solid')
  const second = buildSlabGeometry({ ...slab, id: 'slab_second' }, ctx, 'solid')
  expect(first.children.map((mesh) => mesh.userData.slotId)).toEqual(['surface', 'side', 'side'])
  const [, side, skirt] = first.children as Mesh[]
  expect(side!.material).toBe((second.children[1] as Mesh).material)
  expect(side!.material).toBe(skirt!.material)
  expect(side!.geometry).toBe((second.children[1] as Mesh).geometry)
  expect(side!.geometry.userData.shared).toBe(true)

  root.add(first)
  sceneRegistry.nodes.set(slab.id, first)
  useScene.setState({ nodes: { ...nodes, [slab.id]: slab } })
  const entries = collectBatchCandidate(slab.id)!.entries
  expect(entries).toHaveLength(3)
  expect(entries.every((entry) => entry.castShadow && entry.receiveShadow)).toBe(true)

  const glass = SlabNode.parse({ ...slab, slots: { side: 'scene:sm_transparent' } })
  const painted = buildSlabGeometry(
    glass,
    {
      ...ctx,
      materials: {
        sm_transparent: {
          id: 'sm_transparent',
          name: 'Glass',
          material: { properties: { color: '#abcdef', opacity: 0.3, transparent: true } },
        },
      },
    } as never,
    'solid',
  )
  root.add(painted)
  sceneRegistry.nodes.set(slab.id, painted)
  const paintedEntries = collectBatchCandidate(slab.id)!.entries
  expect(paintedEntries.map((entry) => entry.mesh.userData.slotId)).toEqual(['surface'])

  const sideDisposals = onDispose(side!.material as Material)
  disposeObject3DResources(first)
  expect(sideDisposals()).toBe(0)
})

test('clearing the material cache disposes shared slab materials only after the frame, and rebuilds get fresh ones', () => {
  const { node: levelNode } = level()
  const ctx = { parent: levelNode, children: [], siblings: [], resolve: () => undefined } as never
  const preset = {
    ...MATERIAL_CATALOG[0]!,
    id: 'surface-cache-test',
    preset: { ...MATERIAL_CATALOG[0]!.preset, maps: {} },
  }
  registerLibraryMaterials([preset])
  const slab = SlabNode.parse({
    id: 'slab_legacy',
    parentId: levelNode.id,
    materialPreset: 'library:surface-cache-test',
    polygon: [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ],
  })
  useScene.setState({
    nodes: { [levelNode.id]: levelNode, [slab.id]: slab },
    dirtyNodes: new Set(),
  })
  expect(getMaterialPresetByRef(slab.materialPreset!)).toBeDefined()
  const first = buildSlabGeometry(slab, ctx, 'solid')
  const top = (first.children[0] as Mesh).material as Material
  const side = (first.children[1] as Mesh).material as Material
  expect((buildSlabGeometry(slab, ctx, 'solid').children[0] as Mesh).material).toBe(top)
  const topDisposals = onDispose(top)
  const sideDisposals = onDispose(side)
  disposeObject3DResources(first)
  expect(topDisposals() + sideDisposals()).toBe(0)
  expect(top.transparent).toBe(false)

  clearMaterialCache()
  expect(topDisposals() + sideDisposals()).toBe(0)
  expect(useScene.getState().dirtyNodes.has(slab.id)).toBe(true)
  const replacement = buildSlabGeometry(slab, ctx, 'solid')
  expect((replacement.children[0] as Mesh).material).not.toBe(top)
  expect((replacement.children[1] as Mesh).material).not.toBe(side)
  expect((buildSlabGeometry(slab, ctx, 'solid').children[0] as Mesh).material).toBe(
    (replacement.children[0] as Mesh).material,
  )
  flushAfterViewerFrame()
  expect(topDisposals()).toBe(1)
  expect(sideDisposals()).toBe(1)
  expect(resolveSlotDefaultMaterial('#cccccc', 'solid', 0.8)).not.toBe(
    resolveSlotDefaultMaterial('#cccccc', 'rendered', 0.8),
  )
  expect(resolveSlotDefaultMaterial('#cccccc', 'rendered', 0.8)).not.toBe(
    resolveSlotDefaultMaterial('#cccccc', 'rendered', 0.4),
  )
})

test('a ceiling rebuilt in its own frame pass is batched again with the replacement geometry', async () => {
  const { node: levelNode, root } = level()
  const material = new MeshBasicMaterial()
  const nodes: Record<string, AnyNode> = { [levelNode.id]: levelNode }
  const meshes = Array.from({ length: 4 }, (_, i) => {
    const node = CeilingNode.parse({
      id: `ceiling_${i}`,
      parentId: levelNode.id,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
      height: 3,
    })
    nodes[node.id] = node
    // Empty until the ceiling system builds it from the dirty mark below.
    const mesh = new Mesh(new BufferGeometry(), material)
    root.add(mesh)
    sceneRegistry.nodes.set(node.id, mesh)
    sceneRegistry.byType.ceiling!.add(node.id)
    return mesh
  })
  useScene.setState({ nodes, dirtyNodes: new Set(Object.keys(nodes).slice(1) as never[]) })
  const { frame, settle } = await mount(
    <>
      <CeilingSystem />
      <NodeBatchSystem />
    </>,
  )
  await settle()
  expect(batched(meshes[0]!)).toBe(true)

  const previous = meshes[0]!.geometry
  useScene.setState({
    nodes: {
      ...nodes,
      ceiling_0: {
        ...nodes.ceiling_0!,
        polygon: [
          [0, 0],
          [8, 0],
          [8, 2],
          [0, 2],
        ],
      } as AnyNode,
    },
  })
  useScene.getState().markDirty('ceiling_0' as never)
  await frame()
  expect(useScene.getState().dirtyNodes.has('ceiling_0' as never)).toBe(false)
  expect(meshes[0]!.geometry).not.toBe(previous)
  expect(batched(meshes[0]!)).toBe(false)
  now += 181
  await frame()
  expect(batched(meshes[0]!)).toBe(true)
  const packed = batches(root) as Mesh[]
  expect(
    packed.some((batch) =>
      Array.from((batch.geometry as BufferGeometry).attributes.position!.array).includes(8),
    ),
  ).toBe(true)
})

test('a column whose dirty mark the floor-elevation pass consumes first still leaves its batch', async () => {
  registerNode({
    kind: 'column',
    elementBase: true,
    schemaVersion: 4,
    capabilities: {
      batchable: columnBatchable,
      floorPlaced: { footprint: () => ({ dimensions: [0.3, 3, 0.3] }) },
    },
  } as never)
  const { node: levelNode, root } = level()
  const material = new MeshBasicMaterial()
  const nodes: Record<string, AnyNode> = { [levelNode.id]: levelNode }
  const meshes = Array.from({ length: 3 }, (_, i) => {
    const id = `column_${i}`
    nodes[id] = {
      id,
      type: 'column',
      shapeSource: { kind: 'native', recipeId: 'column' },
      params: {},
      containedIn: levelNode.id,
      parentId: levelNode.id,
      visible: true,
      children: [],
      position: [i, 0, 0],
      rotation: 0,
    } as never
    const mesh = new Mesh(new BoxGeometry(), material)
    mesh.position.x = i
    root.add(mesh)
    sceneRegistry.nodes.set(id, mesh)
    sceneRegistry.byType.column!.add(id)
    return mesh
  })
  useScene.setState({ nodes, dirtyNodes: new Set() })
  const { frame, settle } = await mount(
    <>
      <FloorElevationSystem />
      <NodeBatchSystem />
    </>,
  )
  await settle()
  expect(batched(meshes[0]!)).toBe(true)

  // An undo (or an MCP or collaborator write) moves the column: a store write plus a dirty mark.
  useScene.setState({
    nodes: { ...useScene.getState().nodes, column_0: { ...nodes.column_0!, position: [5, 0, 0] } },
  })
  meshes[0]!.position.x = 5
  useScene.getState().markDirty('column_0' as never)
  await frame()
  expect(useScene.getState().dirtyNodes.has('column_0' as never)).toBe(false)
  expect(batched(meshes[0]!)).toBe(false)
  now += 181
  await frame()
  expect(batched(meshes[0]!)).toBe(true)
})

/** Three slabs on one library preset, rebuilt by the geometry system and batched. */
async function slabsOnPreset() {
  const preset = {
    ...MATERIAL_CATALOG[0]!,
    id: 'slab-cache-fixture',
    preset: { ...MATERIAL_CATALOG[0]!.preset, maps: {} },
  }
  registerLibraryMaterials([preset])
  registerNode({
    kind: 'slab',
    elementBase: true,
    schemaVersion: 2,
    schema: SlabNode,
    geometry: buildSlabGeometry,
    capabilities: { batchable: surfaceBatchable },
  } as never)
  const { node: levelNode, root } = level(['slab_0', 'slab_1', 'slab_2'])
  const nodes: Record<string, AnyNode> = { [levelNode.id]: levelNode }
  const slabs = Array.from({ length: 3 }, (_, i) => {
    const node = SlabNode.parse({
      id: `slab_${i}`,
      parentId: levelNode.id,
      materialPreset: 'library:slab-cache-fixture',
      polygon: [
        [3 * i, 0],
        [3 * i + 2, 0],
        [3 * i + 2, 2],
        [3 * i, 2],
      ],
    })
    nodes[node.id] = node
    const group = new Group()
    root.add(group)
    sceneRegistry.nodes.set(node.id, group)
    sceneRegistry.byType.slab!.add(node.id)
    return group
  })
  useScene.setState({ nodes, dirtyNodes: new Set(levelNode.children as never[]), materials: {} })
  const pipeline = await mount(
    <>
      <GeometrySystem />
      <NodeBatchSystem />
    </>,
  )
  await pipeline.frame()
  return { ...pipeline, root, slabs, nodes, levelNode }
}

test('cache clear releases slab batches and a moved slab rejoins its peers under the fresh material', async () => {
  const { frame, settle, root, slabs, levelNode } = await slabsOnPreset()
  await settle()
  expect(batches(root)).toHaveLength(2)
  const top = slabs[0]!.children[0] as Mesh
  const oldMaterials = [top.material, (slabs[0]!.children[1] as Mesh).material] as Material[]
  const disposed = new Set<Material>()
  for (const material of oldMaterials)
    material.addEventListener('dispose', () => {
      expect((batches(root) as Mesh[]).some((batch) => batch.material === material)).toBe(false)
      disposed.add(material)
    })
  clearMaterialCache()
  expect(disposed.size).toBe(0)
  expect(batches(root)).toHaveLength(0)
  expect(levelNode.children.every((id) => useScene.getState().dirtyNodes.has(id as never))).toBe(
    true,
  )
  await frame()
  expect(disposed.size).toBe(2)
  await settle()
  const fresh = (slabs[0]!.children[0] as Mesh).material
  const batch = (batches(root) as Mesh[]).find((candidate) => candidate.material === fresh) as
    | (Mesh & { instanceCount: number })
    | undefined
  expect(batch?.instanceCount).toBe(3)

  useLiveTransforms.getState().set('slab_0', { position: [4, 0, 0], rotation: 0 })
  slabs[0]!.position.x = 4
  await frame()
  expect(batch!.instanceCount).toBe(2)
  useLiveTransforms.getState().clear('slab_0')
  await settle()
  expect((batches(root) as Mesh[]).find((candidate) => candidate.material === fresh)).toBe(batch)
  expect(batch!.instanceCount).toBe(3)
  expect(batches(root)).toHaveLength(2)
  for (const slab of slabs)
    for (const mesh of slab.children as Mesh[]) expect(batched(mesh)).toBe(true)
})

test('cancelling a slab paint preview after a cache clear never restores a disposed material', async () => {
  const { frame, slabs, nodes } = await slabsOnPreset()
  const mesh = slabs[0]!.children[0] as Mesh
  const original = mesh.material as Material
  let disposed = false
  original.addEventListener('dispose', () => {
    disposed = true
  })
  let assigned: Mesh['material'] = original
  Object.defineProperty(mesh, 'material', {
    get: () => assigned,
    set: (material: Mesh['material']) => {
      expect(disposed && material === original).toBe(false)
      assigned = material
    },
  })
  const cancel = slabPaint.applyPreview!({
    node: nodes.slab_0,
    root: slabs[0],
    role: 'surface',
    material: { properties: { color: '#ff0000' } },
    materialPreset: undefined,
  } as never)
  expect(cancel).toBeDefined()
  clearMaterialCache()
  await frame()
  expect(disposed).toBe(true)
  const current = (slabs[0]!.children[0] as Mesh).material
  cancel!()
  expect((slabs[0]!.children[0] as Mesh).material).toBe(current)
})

test('a selected slab whose material cache is cleared never gets a disposed original back on deselect', async () => {
  const { frame, slabs } = await slabsOnPreset()
  await mount(<SelectionManager />)
  const mesh = slabs[0]!.children[0] as Mesh
  const original = mesh.material as Material
  let disposed = false
  original.addEventListener('dispose', () => {
    disposed = true
  })
  let assigned: Mesh['material'] = original
  Object.defineProperty(mesh, 'material', {
    get: () => assigned,
    set: (material: Mesh['material']) => {
      expect(disposed && material === original).toBe(false)
      assigned = material
    },
  })
  await act(async () =>
    useViewer.setState({
      selection: { ...useViewer.getState().selection, selectedIds: ['slab_0'] },
    }),
  )
  await frame()
  expect(mesh.material).not.toBe(original)
  clearMaterialCache()
  expect(disposed).toBe(false)
  await frame()
  expect(disposed).toBe(true)
  // The selected slab may already wear a fresh highlight. Its unselected peer
  // uses the same preset and exposes the base material that deselection must restore.
  const current = (slabs[1]!.children[0] as Mesh).material as Material
  const selected = (slabs[0]!.children[0] as Mesh).material as Material
  expect(current).not.toBe(original)
  const baseDisposals = onDispose(current)
  const highlightDisposals = selected === current ? null : onDispose(selected)
  await act(async () =>
    useViewer.setState({ selection: { ...useViewer.getState().selection, selectedIds: [] } }),
  )
  await frame()
  expect((slabs[0]!.children[0] as Mesh).material).toBe(current)
  expect(baseDisposals()).toBe(0)
  if (highlightDisposals) expect(highlightDisposals()).toBe(1)
})

test('a scripted door with a clip keeps drawing its own leaves while plain doors beside it batch', async () => {
  nodeRegistry._register({
    kind: 'door',
    elementBase: true,
    schemaVersion: 3,
    capabilities: { batchable: doorBatchable },
  } as never)
  const { node: levelNode, root } = level()
  const wall = {
    id: 'wall_test',
    type: 'wall',
    containedIn: levelNode.id,
    shapeSource: { kind: 'native', recipeId: 'wall' },
    start: [0, 0],
    end: [10, 0],
    params: {},
    links: [],
    parentId: levelNode.id,
    visible: true,
    children: [],
  }
  const material = new MeshBasicMaterial()
  const nodes: Record<string, AnyNode> = {
    [levelNode.id]: levelNode,
    [wall.id]: wall as unknown as AnyNode,
  }
  const doors = ['door_clip', 'door_a', 'door_b', 'door_c'].map((id) => {
    nodes[id] = DoorNode.parse({ id, parentId: wall.id, position: [2, 1.05, 0] })
    const group = new Group()
    // The leaf of a scripted door, as its model puts it under the door's registered group.
    const leaf = new Mesh(new BoxGeometry(), material)
    leaf.name = 'leaf_0'
    group.add(leaf)
    root.add(group)
    sceneRegistry.nodes.set(id, group)
    sceneRegistry.byType.door!.add(id)
    return leaf
  })
  // What the item renderer registers once the door's artifact has loaded.
  itemClipRegistry.set('door_clip', [] as never)
  useScene.setState({ nodes, dirtyNodes: new Set() })
  // These meshes already represent the settled host. No opening renderer
  // is mounted here to acknowledge its projected attachment.
  for (const node of Object.values(nodes)) useScene.getState().clearDirty(node.id)
  const { settle } = await mount(<NodeBatchSystem />)
  try {
    await settle()
    expect(doors.slice(1).map(batched)).toEqual([true, true, true])
    expect(batched(doors[0]!)).toBe(false)
  } finally {
    itemClipRegistry.delete('door_clip')
  }
})

test('thumbnail release wakes a resting batch and rejoins after the settle window', async () => {
  registerNode({
    kind: 'column',
    elementBase: true,
    schemaVersion: 4,
    capabilities: { batchable: columnBatchable },
  } as never)
  const { node: levelNode, root } = level()
  const material = new MeshBasicMaterial(),
    geometry = new BoxGeometry()
  const nodes: Record<string, AnyNode> = { [levelNode.id]: levelNode }
  const meshes = Array.from({ length: 3 }, (_, i) => {
    const id = `column_capture${i}`
    nodes[id] = {
      id,
      type: 'column',
      shapeSource: { kind: 'native', recipeId: 'column' },
      params: {},
      containedIn: levelNode.id,
      parentId: levelNode.id,
      visible: true,
      children: [],
      position: [i, 0, 0],
      rotation: 0,
    } as never
    const mesh = new Mesh(geometry, material)
    mesh.position.x = i
    root.add(mesh)
    sceneRegistry.nodes.set(id, mesh)
    sceneRegistry.byType.column!.add(id)
    return mesh
  })
  useScene.setState({ nodes, dirtyNodes: new Set() })
  // The thumbnail fixture supplies completed meshes without mounting their renderer.
  for (const node of Object.values(nodes)) useScene.getState().clearDirty(node.id)
  let wakes = 0
  const wake = () => {
    wakes++
  }
  function Batch() {
    useThree().invalidate = wake
    return <NodeBatchSystem />
  }
  const { frame, settle } = await mount(<Batch />)
  await settle()
  expect(meshes.every(batched)).toBe(true)
  const timers: (() => void)[] = []
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    timers.push(callback)
    return 1
  }) as typeof setTimeout)
  try {
    wakes = 0
    emitter.emit('thumbnail:before-capture', undefined)
    expect(meshes.some(batched)).toBe(false)
    // The picture is still being taken: nothing wakes the batch to take the sources back.
    expect(timers).toHaveLength(0)
    emitter.emit('thumbnail:after-capture', undefined)
    expect(meshes.some(batched)).toBe(false)
    expect(timers).toHaveLength(1)
    now += 201
    timers.shift()!()
    expect(wakes).toBe(1)
    await frame()
    expect(meshes.every(batched)).toBe(true)
  } finally {
    timer.mockRestore()
    material.dispose()
    geometry.dispose()
  }
})

/** A floor of finished columns, each one mesh of the same shape and material. */
function columns(prefix: string, count: number) {
  registerNode({
    kind: 'column',
    elementBase: true,
    schemaVersion: 4,
    capabilities: { batchable: columnBatchable },
  } as never)
  const { node: levelNode, root } = level()
  const material = new MeshBasicMaterial()
  const geometry = new BoxGeometry()
  const nodes: Record<string, AnyNode> = { [levelNode.id]: levelNode }
  const meshes = Array.from({ length: count }, (_, i) => {
    const id = `${prefix}${i}`
    nodes[id] = ColumnNode.parse({ id, parentId: levelNode.id, position: [i, 0, 0] })
    const mesh = new Mesh(geometry, material)
    mesh.position.x = i
    root.add(mesh)
    sceneRegistry.nodes.set(id, mesh)
    sceneRegistry.byType.column!.add(id)
    return mesh
  })
  useScene.setState({ nodes, dirtyNodes: new Set() })
  // The meshes are complete already: no renderer is mounted to clear these marks.
  for (const node of Object.values(nodes)) useScene.getState().clearDirty(node.id)
  return { nodes, root, meshes, material, geometry }
}

test('a full capture keeps every source drawing itself until the last capture in flight ends', async () => {
  const { root, meshes, material, geometry } = columns('column_pair', 3)
  const { frame, settle } = await mount(<NodeBatchSystem />)
  await settle()
  expect(meshes.every(batched)).toBe(true)
  const before = (event?: { preserveLod?: boolean }) =>
    emitter.emit('thumbnail:before-capture', event)
  const after = () => emitter.emit('thumbnail:after-capture', undefined)
  /** A second of frames: well past the quiet window a join waits for. */
  const second = async () => {
    now += 1000
    for (let i = 0; i < 5; i++) await frame()
  }
  try {
    // A routine look starts inside a full capture and one of the two ends: `after-capture`
    // names neither, so the sources stay out until both have ended.
    before(undefined)
    before({ preserveLod: true })
    expect(meshes.some(batched)).toBe(false)
    after()
    await second()
    expect(meshes.some(batched)).toBe(false)
    expect(batches(root)).toHaveLength(0)
    after()
    await settle()
    expect(meshes.every(batched)).toBe(true)

    // The other order, and a capture long enough for any wake to have fired.
    before({ preserveLod: true })
    expect(meshes.every(batched)).toBe(true)
    before(undefined)
    await second()
    expect(meshes.some(batched)).toBe(false)
    after()
    await second()
    expect(meshes.some(batched)).toBe(false)
    after()
    await settle()
    expect(meshes.every(batched)).toBe(true)

    // An `after-capture` with no capture in flight ends nothing: the next capture still pairs.
    after()
    before(undefined)
    await second()
    expect(meshes.some(batched)).toBe(false)
    after()
    await settle()
    expect(meshes.every(batched)).toBe(true)

    // A routine look alone ends without standing anything down.
    before({ preserveLod: true })
    after()
    await second()
    expect(meshes.every(batched)).toBe(true)

    // An export: the LOD0 lock, then the capture pair around its clone, ended under the lock.
    const release = await acquireLod0Lock()
    before(undefined)
    expect(meshes.some(batched)).toBe(false)
    after()
    await second()
    expect(meshes.some(batched)).toBe(false)
    release()
    await settle()
    expect(meshes.every(batched)).toBe(true)
  } finally {
    material.dispose()
    geometry.dispose()
  }
})

test('a capture whose listener throws still ends: the probe and an export rethrow, and the sources rejoin', async () => {
  // The scripted probe mounts for `?perf` pages only.
  ;(window as unknown as { location: { search: string } }).location.search = '?perf'
  const { nodes, root, meshes, material, geometry } = columns('column_thrown', 3)
  const { frame, settle } = await mount(<NodeBatchSystem />)
  await settle()
  expect(meshes.every(batched)).toBe(true)
  const { simulateCapture } = (
    window as unknown as {
      __itemBatch: { simulateCapture: () => { batchMeshes: number; held: number } }
    }
  ).__itemBatch
  /** The sources drawing themselves now, and batched again a second of frames later. */
  const rejoins = async () => {
    expect(meshes.some(batched)).toBe(false)
    now += 1000
    for (let i = 0; i < 5; i++) await frame()
    expect(meshes.every(batched)).toBe(true)
    expect(batches(root).length).toBeGreaterThan(0)
  }
  const thrownBy = async (capture: () => unknown) => {
    try {
      await capture()
    } catch (error) {
      return error
    }
  }
  // Registered after the batch system's own listener: its capture is already counted when this throws.
  const failure = new Error('capture listener failed')
  const thrower = () => {
    throw failure
  }
  let ended = 0
  const onEnd = () => {
    ended++
  }
  emitter.on('thumbnail:before-capture', thrower)
  emitter.on('thumbnail:after-capture', onEnd)
  // Bun has no FileReader: the GLB writer reads its blobs through this one.
  const reader = Object.getOwnPropertyDescriptor(globalThis, 'FileReader')
  Object.defineProperty(globalThis, 'FileReader', {
    configurable: true,
    value: class {
      result?: ArrayBuffer
      onloadend?: () => void
      async readAsArrayBuffer(blob: Blob) {
        this.result = await blob.arrayBuffer()
        this.onloadend?.()
      }
    },
  })
  try {
    expect(await thrownBy(simulateCapture)).toBe(failure)
    await rejoins()
    expect(ended).toBe(1)
    expect(await thrownBy(() => exportSceneToGlb(root, nodes))).toBe(failure)
    expect(lod0Locked()).toBe(false)
    await rejoins()
    expect(ended).toBe(2)

    // Clean captures after them pair as usual.
    emitter.off('thumbnail:before-capture', thrower)
    expect(simulateCapture()).toMatchObject({ batchMeshes: 0, held: 0 })
    await rejoins()
    const glb = Buffer.from(await exportSceneToGlb(root, nodes))
    expect(glb.toString('ascii', 0, 4)).toBe('glTF')
    expect(lod0Locked()).toBe(false)
    await rejoins()
    expect(ended).toBe(4)
  } finally {
    emitter.off('thumbnail:before-capture', thrower)
    emitter.off('thumbnail:after-capture', onEnd)
    if (reader) Object.defineProperty(globalThis, 'FileReader', reader)
    else Reflect.deleteProperty(globalThis, 'FileReader')
    material.dispose()
    geometry.dispose()
  }
})

test('a routine look keeps the batches, gives back what changed since their last frame, and stands down for a changed look', async () => {
  const { nodes, root, meshes, material, geometry } = columns('column_look', 4)
  const { frame, settle } = await mount(<NodeBatchSystem />)
  await settle()
  expect(meshes.every(batched)).toBe(true)
  const drawn = batches(root)
  expect(drawn).toHaveLength(1)
  /** How many source parts the batch still draws. */
  const parts = () => (drawn[0] as Mesh & { instanceCount: number }).instanceCount
  expect(parts()).toBe(4)
  try {
    // view_scene: a capture session freezes batch frames, then the picture is announced.
    emitter.emit('camera-controls:capture-session', { owner: 'look', active: true })
    emitter.emit('thumbnail:before-capture', { preserveLod: true })
    expect(meshes.every(batched)).toBe(true)
    expect(batches(root)).toEqual(drawn)

    // An agent's edit lands between two looks of one session: no batch frame has seen it.
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        column_look0: { ...nodes.column_look0!, position: [9, 0, 0] } as never,
      },
    })
    meshes[0]!.position.x = 9
    useScene.getState().markDirty('column_look0' as never)
    await frame()
    expect(batched(meshes[0]!)).toBe(true)
    emitter.emit('thumbnail:before-capture', { preserveLod: true })
    expect(meshes.map(batched)).toEqual([false, true, true, true])
    expect(parts()).toBe(3)

    // A node deleted the same way stops drawing from the batch.
    const { column_look1: _gone, ...rest } = useScene.getState().nodes as Record<string, AnyNode>
    useScene.setState({ nodes: rest as never })
    sceneRegistry.nodes.delete('column_look1')
    sceneRegistry.byType.column!.delete('column_look1')
    root.remove(meshes[1]!)
    emitter.emit('thumbnail:before-capture', { preserveLod: true })
    expect(meshes.map(batched)).toEqual([false, false, true, true])
    expect(parts()).toBe(2)

    // The session changed the look after the batches' last frame: every source draws itself.
    useViewer.setState({ textures: !useViewer.getState().textures })
    emitter.emit('thumbnail:before-capture', { preserveLod: true })
    expect(meshes.some(batched)).toBe(false)
    expect(batches(root)).toHaveLength(0)
  } finally {
    emitter.emit('camera-controls:capture-session', { owner: 'look', active: false })
    material.dispose()
    geometry.dispose()
  }
})
