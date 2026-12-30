import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  type BatchableConfig,
  BlockNode,
  ColumnNode,
  DoorNode,
  elementBaseKind,
  ItemNode,
  initSpatialGridSync,
  itemClipRegistry,
  LevelNode,
  MaterialSchema,
  nodeRegistry,
  PipeFittingNode,
  RoofNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  sceneRegistry,
  setItemAnimationActive,
  spatialGridManager,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import * as viewerExports from '@pascal-app/viewer'
import {
  getViewerVisualBudget,
  notifyUserEditCommitted,
  SCENE_LAYER,
  setSurfaceRaycastLayers,
  useViewer,
} from '@pascal-app/viewer'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import {
  BackSide,
  Box3,
  BoxGeometry,
  type BufferAttribute,
  Color,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  StaticDrawUsage,
  Vector3,
} from 'three'
import {
  combinePaintPreviews,
  createPaintPreviewOwner,
} from '../../../../editor/src/lib/paint-preview-owner'
import { commitPaintScopeFanout } from '../../../../editor/src/lib/paint-scope'
import { scenePendingWork } from '../../../../viewer/dist/lib/perf-pending-work'
import { applyShadowOnly, clearShadowOnly } from '../../../../viewer/src/lib/shadow-only'
import { createTestEngine } from '../../__tests__/harness'
import { blockDefinition } from '../../block/definition'
import { buildBlockGeometry } from '../../block/geometry'
import { getCeilingMaterials } from '../../ceiling/materials'
import { ceilingPaint } from '../../ceiling/paint'
import { importedMeshDefinition } from '../../imported-mesh/definition'
import { setProceduralMotionPlaying } from '../../procedural-item/animation'
import { proceduralItemDefinition } from '../../procedural-item/definition'
import { shelfDefinition } from '../../shelf/definition'
import { shelfPaint } from '../../shelf/paint'
import {
  createSlotPaintCapability,
  isSlotPaintPreviewActive,
  subscribeSlotPaintPreviews,
} from '../slot-paint'
import {
  columnBatchable,
  doorBatchable,
  itemBatchable,
  staticBatchable,
  surfaceBatchable,
  windowBatchable,
} from './batchable'
import { collectBatchCandidate, collectTintedNodes } from './candidates'
import { hideNodeForPreview, releaseFromBatch } from './release'
import { NodeBatchStore } from './store'
import {
  captureChangedNodes,
  getNodeBatchStats,
  NodeBatchSystem,
  resetNodeBatchState,
  runBatchFrame,
  subscribeBatchInteractions,
} from './system'

let now = 0
let restoreClock: () => void
let unsubscribe: () => void
const wakeRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
const originalViewer = useViewer.getState()
const stores: NodeBatchStore[] = []
const restores: Array<() => void> = []

/** The batch reads each kind's `capabilities.batchable` from the registry. */
const BATCHABLE_KINDS: Record<string, BatchableConfig> = {
  item: itemBatchable,
  column: columnBatchable,
  door: doorBatchable,
  window: windowBatchable,
  ceiling: surfaceBatchable,
  slab: surfaceBatchable,
}

let restoreRegistry: (() => void) | null = null
function registerBatchable(kinds: Record<string, BatchableConfig>) {
  restoreRegistry ??= nodeRegistry._snapshot()
  for (const [kind, batchable] of Object.entries(kinds)) {
    nodeRegistry._register({
      kind,
      schemaVersion: elementBaseKind(kind)?.version ?? 1,
      elementBase: Boolean(elementBaseKind(kind)),
      capabilities: { batchable },
    } as never)
  }
}

beforeEach(() => {
  now = 0
  registerBatchable(BATCHABLE_KINDS)
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  restoreClock = () => clock.mockRestore()
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, dirtyNodes: new Set(), materials: {}, rootNodeIds: [] } as never)
  useViewer.setState({
    selection: { ...originalViewer.selection, selectedIds: [], levelId: null },
    previewSelectedIds: [],
    externalSelectedIds: [],
    hoveredId: null,
    levelMode: 'stacked',
    hideLevelsAboveSelection: false,
    levelsRevealing: [],
  } as never)
  unsubscribe = subscribeBatchInteractions(() => {})
})

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore()
  restoreRegistry?.()
  restoreRegistry = null
  unsubscribe()
  useLiveTransforms.getState().clearAll()
  useLiveNodeOverrides.getState().clearAll()
  useInteractive.setState({ doorAnimations: {}, windowAnimations: {} })
  useScene.setState({ hydrationToken: null } as never)
  resetNodeBatchState()
  for (const store of stores.splice(0)) store.disposeAll()
  if (wakeRef.current) clearTimeout(wakeRef.current)
  wakeRef.current = null
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, dirtyNodes: new Set(), rootNodeIds: [] } as never)
  useViewer.setState(originalViewer)
  restoreClock()
})

function frame() {
  runBatchFrame(() => {}, wakeRef)
}
function settle() {
  frame()
  now += 181
  frame()
}

function setup(kind = 'ceiling', count = 4) {
  const root = new Group()
  sceneRegistry.nodes.set('level_test', root)
  sceneRegistry.byType.level!.add('level_test')
  const material = new MeshBasicMaterial({ side: BackSide })
  const meshes = Array.from({ length: count }, (_, index) => {
    const id = `${kind}_${index}`
    const mesh = new Mesh(new BoxGeometry(), material)
    mesh.userData.itemModelSettled = true
    root.add(mesh)
    sceneRegistry.nodes.set(id, mesh)
    sceneRegistry.byType[kind]!.add(id)
    return mesh
  })
  useScene.setState({
    nodes: {
      level_test: LevelNode.parse({ id: 'level_test', level: 0 }),
      ...Object.fromEntries(
        meshes.map((_, index) => {
          const id = `${kind}_${index}`
          if (kind === 'stair') return [id, StairNode.parse({ id, parentId: 'level_test' })]
          if (kind === 'door' || kind === 'window')
            return [
              id,
              (kind === 'door' ? DoorNode : WindowNode).parse({
                id,
                parentId: 'level_test',
                position: [index + 1, 1, 0],
              }),
            ]
          if (kind === 'wall')
            return [id, WallNode.parse({ id, parentId: 'level_test', start: [0, 0], end: [8, 0] })]
          if (kind === 'slab')
            return [id, SlabNode.parse({ id, parentId: 'level_test', polygon: [] })]
          if (kind === 'column') return [id, ColumnNode.parse({ id, parentId: 'level_test' })]
          if (kind === 'pipe-fitting')
            return [id, PipeFittingNode.parse({ id, parentId: 'level_test' })]
          return [id, { id, type: kind, parentId: 'level_test', visible: true, children: [] }]
        }),
      ),
    },
  } as never)
  // These source meshes are already built; this fixture mounts no dirty consumer.
  for (let index = 0; index < count; index++)
    useScene.getState().clearDirty(`${kind}_${index}` as AnyNodeId)
  return { root, meshes, material }
}

function candidate(id: string) {
  const result = collectBatchCandidate(id)
  if (!result) throw new Error(`Expected candidate: ${id}`)
  return result
}

function batches(root: Group) {
  return root.children.filter((child) => child.name === 'item-batch') as (Mesh & {
    instanceCount: number
  })[]
}

async function batchOwner(clock: () => number) {
  const options = { externalLoop: true, bridgeGlobalDemand: false, now: clock }
  const { engine } = await createTestEngine(options)
  const { workBudget: frameBudget, residency, renderer, viewportSize } = engine
  const tick = (camera = engine.camera, moving = false, tiers = 0) => {
    frameBudget.beginFrame({
      ...engine.viewPose(camera),
      epoch: residency.epoch,
      moving,
      capture: false,
      deadline: clock() + (moving ? 10 : 100),
      viewport: { width: 800, height: 600, dpr: 1 },
      pass: 'beauty',
    })
    frameBudget.pendingTiers = tiers
    runBatchFrame(() => {}, wakeRef, camera, {
      frameBudget,
      residency,
      renderer,
      viewportSize,
    } as never)
  }
  return { engine, tick }
}

test('paced level joins preserve authored draw order and hit ranges without rejoining the foreground', async () => {
  const camera = new PerspectiveCamera()
  const { engine: owner, tick: run } = await batchOwner(() => 0)
  const building = { id: 'building_b', type: 'building', children: [] as string[] }
  const nodes: Record<string, unknown> = { [building.id]: building }
  const roots = new Map<number, Group>()
  const material = new MeshBasicMaterial()
  const geometry = new BoxGeometry()
  for (const n of [4, 3, 2, 1, 0]) {
    const root = new Group()
    roots.set(n, root)
    root.position.x = [43, 57, 120, 150, 170][n]!
    const id = `level_${n}`
    const children = [`column_${n}_b`, `column_${n}_a`]
    for (const [i, child] of children.entries()) {
      const mesh = new Mesh(geometry, material)
      mesh.position.x = 2 - i
      root.add(mesh)
      sceneRegistry.nodes.set(child, mesh)
      sceneRegistry.byType.column.add(child)
      nodes[child] = ColumnNode.parse({ id: child, parentId: id })
    }
    sceneRegistry.nodes.set(id, root)
    sceneRegistry.byType.level.add(id)
    building.children.push(id)
    nodes[id] = { id, type: 'level', level: n, parentId: building.id, height: 10, children }
  }
  useScene.setState({ nodes } as never)
  // The fixture supplies the finished meshes itself.
  for (const id of Object.keys(nodes)) useScene.getState().clearDirty(id as AnyNodeId)
  owner.residency.setActiveFloorWindow(building.id, 30, 1)
  const tick = () => run(camera, true)
  try {
    tick()
    now = 181
    tick()
    const first = batches(roots.get(0)!)[0]!
    expect(first).toBeDefined()
    expect(batches(roots.get(3)!)).toHaveLength(1)
    expect(batches(roots.get(1)!)).toHaveLength(0)
    expect(wakeRef.current).not.toBeNull()
    expect(roots.get(4)!.children.every((mesh) => mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
    tick()
    tick()
    expect(wakeRef.current).toBeNull()
    expect(getNodeBatchStats()).toMatchObject({ nodes: 10, joins: 10, overflowRebuilds: 0 })
    expect(batches(roots.get(0)!)[0]).toBe(first)
    for (const [n, root] of roots) {
      const draw = batches(root)[0]!
      expect(draw.userData.templateNodeIds).toEqual([`column_${n}_b`, `column_${n}_a`])
      expect(draw.userData.templateRanges.map((r: { nodeId: string }) => r.nodeId)).toEqual(
        draw.userData.templateNodeIds,
      )
      expect(draw.geometry.index!.array).toEqual(first.geometry.index!.array)
      expect(draw.geometry.attributes.position!.array).toEqual(
        first.geometry.attributes.position!.array,
      )
    }
  } finally {
    await owner.dispose()
    geometry.dispose()
    material.dispose()
  }
})

test('collects the ceiling root mesh, pruning hosted items and the grid even when opaque', () => {
  const { meshes } = setup()
  const mesh = meshes[0]!
  const grid = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  grid.name = 'ceiling-grid'
  const hosted = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  mesh.add(grid, hosted)
  sceneRegistry.nodes.set('item_hosted', hosted)
  useScene.setState({
    nodes: {
      ...useScene.getState().nodes,
      ceiling_0: { ...useScene.getState().nodes.ceiling_0, children: ['item_hosted'] },
      item_hosted: { id: 'item_hosted', type: 'item', parentId: 'ceiling_0' },
    },
  } as never)
  expect(candidate('ceiling_0').entries.map((entry) => entry.mesh)).toEqual([mesh])
  expect(collectBatchCandidate('item_hosted')).toBeNull()
  expect(getCeilingMaterials().bottomMaterial.transparent).toBe(false)
  expect(getCeilingMaterials().bottomMaterial.side).toBe(BackSide)
  expect(getCeilingMaterials().topMaterial.transparent).toBe(true)
  expect(getCeilingMaterials().topMaterial.depthWrite).toBe(false)
})

test('separates both shadow flags and preserves them through capacity growth', () => {
  const { root, meshes } = setup('ceiling', 12)
  for (let i = 0; i < 3; i++) {
    meshes[i]!.castShadow = i === 1
    meshes[i]!.receiveShadow = i === 2
  }
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join([candidate('ceiling_0'), candidate('ceiling_1'), candidate('ceiling_2')], 1)
  expect(batches(root).map((batch) => [batch.castShadow, batch.receiveShadow])).toEqual([
    [false, false],
    [true, false],
    [false, true],
  ])
  store.join(
    meshes.slice(3).map((_, index) => candidate(`ceiling_${index + 3}`)),
    1,
  )
  expect(batches(root)).toHaveLength(3)
  expect(
    batches(root).find((batch) => !batch.castShadow && !batch.receiveShadow)?.instanceCount,
  ).toBe(10)
  expect(batches(root).every((batch) => batch.userData.pascalExport === 'strip')).toBe(true)
})

test.each(['ceiling', 'slab', 'item'])(
  'unselected %s live move releases immediately and rejoins on clear',
  (kind) => {
    const { root, meshes } = setup(kind)
    settle()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    useLiveTransforms.getState().set(`${kind}_0`, { position: [5, 0, 2], rotation: 0 })
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    meshes[0]!.position.set(5, 0, 2)
    settle()
    expect(collectBatchCandidate(`${kind}_0`)).toBeNull()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    useLiveTransforms.getState().clear(`${kind}_0`)
    settle()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    const bounds = batches(root)[0]!.geometry.boundingBox!
    expect(bounds.max.x).toBe(5.5)
    expect(bounds.max.z).toBe(2.5)
  },
)

test('paint fan-out releases secondary targets before swapping and never settles preview material', () => {
  const { root, meshes, material } = setup()
  settle()
  useViewer.setState({ hoveredId: 'ceiling_0' } as never)
  for (const id of ['ceiling_0', 'ceiling_1']) {
    const restore = ceilingPaint.applyPreview({
      node: useScene.getState().nodes[id]!,
      root: sceneRegistry.nodes.get(id)!,
      role: 'surface',
      material: { properties: { color: '#ff0000' } } as never,
      materialPreset: undefined,
    })!
    restores.push(restore)
  }
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(meshes[1]!.material).not.toBe(material)
  expect(isSlotPaintPreviewActive('ceiling_1')).toBe(true)
  settle()
  expect(batches(root).every((batch) => batch.material === material)).toBe(true)
  expect(collectBatchCandidate('ceiling_1')).toBeNull()
  for (const restore of restores.splice(0).reverse()) restore()
  expect(meshes[1]!.material).toBe(material)
  settle()
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(batches(root).every((batch) => batch.material === material)).toBe(true)
})

test('overlapping preview holds end only after the final restore; failed previews release their hold', () => {
  setup()
  const args = {
    node: useScene.getState().nodes.ceiling_0!,
    root: sceneRegistry.nodes.get('ceiling_0')!,
    role: 'surface',
    material: undefined,
    materialPreset: undefined,
  }
  const paint = createSlotPaintCapability({
    resolveRole: () => 'surface',
    applyPreview: () => () => {},
  })
  const first = paint.applyPreview(args)!
  const second = paint.applyPreview(args)!
  first()
  first()
  expect(isSlotPaintPreviewActive('ceiling_0')).toBe(true)
  second()
  expect(isSlotPaintPreviewActive('ceiling_0')).toBe(false)
  const failed = createSlotPaintCapability({
    resolveRole: () => 'surface',
    applyPreview: () => null,
  })
  expect(failed.applyPreview(args)).toBeNull()
  expect(isSlotPaintPreviewActive('ceiling_0')).toBe(false)
})

test.each(['mode', 'selected-level', 'revealing'])(
  'shadow-only candidates are re-offered on %s restoration',
  (change) => {
    const { root, meshes } = setup()
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        level_other: LevelNode.parse({ id: 'level_other', level: -1 }),
      },
    })
    useViewer.setState({
      levelMode: 'solo',
      selection: { ...useViewer.getState().selection, levelId: 'level_other' },
    } as never)
    applyShadowOnly(root)
    settle()
    expect(batches(root)).toHaveLength(0)
    clearShadowOnly(root)
    if (change === 'mode') useViewer.setState({ levelMode: 'stacked' })
    else if (change === 'revealing') useViewer.setState({ levelsRevealing: ['level_test'] })
    else
      useViewer.setState({
        selection: { ...useViewer.getState().selection, levelId: 'level_test' },
      } as never)
    settle()
    expect(batches(root)).toHaveLength(1)
    expect(meshes.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  },
)

test.each([false, true])(
  'a reveal %s on the visible selected level schedules no second join pass',
  (ending) => {
    const { root } = setup('ceiling', 1)
    useViewer.setState({
      hideLevelsAboveSelection: true,
      selection: { ...useViewer.getState().selection, levelId: 'level_test' },
      levelsRevealing: ending ? ['level_test'] : [],
    })
    settle()
    settle()
    expect(batches(root)).toHaveLength(0)
    expect(wakeRef.current).toBeNull()
    const join = spyOn(NodeBatchStore.prototype, 'join')
    try {
      useViewer.setState({ levelsRevealing: ending ? [] : ['level_test'] })
      frame()
      expect(wakeRef.current).toBeNull()
      now += 600
      frame()
      expect(join).not.toHaveBeenCalled()
    } finally {
      join.mockRestore()
    }
  },
)

test.each(['shadow-only', 'hidden'])(
  'a reveal of a %s level re-offers candidates on both start and end',
  (visibility) => {
    const { root } = setup('ceiling', 1)
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        level_other: LevelNode.parse({
          id: 'level_other',
          level: visibility === 'shadow-only' ? -1 : 1,
        }),
      },
    })
    useViewer.setState({
      levelMode: 'solo',
      selection: { ...useViewer.getState().selection, levelId: 'level_other' },
    })
    const hide = () => {
      if (visibility === 'shadow-only') applyShadowOnly(root)
      else root.visible = false
    }
    hide()
    settle()
    const join = spyOn(NodeBatchStore.prototype, 'join')
    // Every node of every wave; a wave that rejects all its nodes never reaches the store.
    const offered = () => join.mock.calls.flatMap(([wave]) => wave.map(({ nodeId }) => nodeId))
    try {
      clearShadowOnly(root)
      root.visible = true
      useViewer.setState({ levelsRevealing: ['level_test'] })
      frame()
      expect(wakeRef.current).not.toBeNull()
      now += 181
      frame()
      expect(offered()).toEqual(['ceiling_0'])
      settle()
      join.mockClear()

      hide()
      useViewer.setState({ levelsRevealing: [] })
      frame()
      expect(wakeRef.current).not.toBeNull()
      now += 181
      frame()
      expect(offered()).toEqual(visibility === 'shadow-only' ? [] : ['ceiling_0'])
    } finally {
      join.mockRestore()
    }
  },
)

test('walkthrough keeps the hovered source available for the first-person outline pass', () => {
  const { meshes } = setup('item')
  settle()
  useViewer.setState({ walkthroughMode: true, hoveredId: 'item_1' })
  expect(collectTintedNodes(new Set(['item_1']))).toEqual(new Set(['item_1']))
  frame()
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
})

test('a stationary switch to Walk does not postpone an already settled join', () => {
  const { root } = setup('column')
  frame()
  now += 181
  useViewer.setState({ walkthroughMode: true })
  frame()
  expect(batches(root)).toHaveLength(1)
  expect(wakeRef.current).toBeNull()
})

test('Orbit and moving Walk keep openings, columns and furniture packed across crosshair changes', () => {
  const { root, meshes } = setup('item')
  const shape = new BoxGeometry(1, 1, 1, 12, 12, 12)
  for (const mesh of meshes) mesh.geometry = shape
  const nodes: Record<string, AnyNode> = { ...useScene.getState().nodes }
  const sources = new Map<string, Mesh>(meshes.map((mesh, i) => [`item_${i}`, mesh]))
  const finish = new MeshBasicMaterial()
  const children: AnyNodeId[] = []
  for (let i = 0; i < 4; i++) {
    const wall = WallNode.parse({
      id: `wall_${i}`,
      parentId: 'level_test',
      start: [0, i],
      end: [8, i],
      children: [`door_${i}`, `window_${i}`],
    })
    const host = new Group()
    root.add(host)
    sceneRegistry.nodes.set(wall.id, host)
    sceneRegistry.byType.wall!.add(wall.id)
    nodes[wall.id] = wall as AnyNode
    children.push(wall.id, `column_${i}` as AnyNodeId, `item_${i}` as AnyNodeId)
    const opening = { parentId: wall.id, wallId: wall.id }
    for (const node of [
      DoorNode.parse({ id: `door_${i}`, ...opening, position: [2, 1, 0] }),
      WindowNode.parse({ id: `window_${i}`, ...opening, position: [5, 1, 0] }),
      ColumnNode.parse({ id: `column_${i}`, parentId: 'level_test' }),
    ]) {
      const mesh = new Mesh(new BoxGeometry(), finish)
      ;(node.type === 'column' ? root : host).add(mesh)
      sources.set(node.id, mesh)
      sceneRegistry.nodes.set(node.id, mesh)
      sceneRegistry.byType[node.type]!.add(node.id)
      nodes[node.id] = node as AnyNode
    }
  }
  nodes.level_test = { ...nodes.level_test, children } as AnyNode
  useScene.setState({ nodes, rootNodeIds: ['level_test'] } as never)
  // The fixture supplies the finished meshes itself.
  for (const id of Object.keys(nodes)) useScene.getState().clearDirty(id as AnyNodeId)
  useViewer.setState({ walkthroughMode: false, xrayFamily: null })
  const camera = new PerspectiveCamera()
  const draw = () => runBatchFrame(() => {}, wakeRef, camera)
  draw()
  now += 181
  draw()
  const containers = batches(root)
  expect(containers.some((mesh) => mesh instanceof InstancedMesh)).toBe(true)
  const stats = getNodeBatchStats()
  expect(stats.nodes).toBe(16)
  const versions = containers.map((m) => m.userData.batchVersion)
  const buffers = containers.map((m) => m.geometry)
  for (const id of [null, 'door_0', 'window_1', 'item_1', 'item_2', 'column_3', null]) {
    useViewer.setState({ walkthroughMode: true, hoveredId: id } as never)
    now += 16
    camera.position.x += 0.3
    draw()
    for (const [key, source] of sources)
      expect(source.layers.isEnabled(SCENE_LAYER)).toBe(key === id)
    expect(getNodeBatchStats()).toEqual(stats)
    expect(containers.reduce((n, m) => n + m.userData.visibleSlices, 0)).toBe(id ? 15 : 16)
  }
  useViewer.setState({ walkthroughMode: false })
  draw()
  expect(getNodeBatchStats()).toEqual(stats)
  expect(batches(root).map((m) => m.userData.batchVersion)).toEqual(versions)
  for (const [i, batch] of batches(root).entries()) {
    expect(batch).toBe(containers[i]!)
    expect(batch.geometry).toBe(buffers[i]!)
  }
})

test('Walk loans only packed parts across idle, motion and crosshair changes', () => {
  const { root, meshes } = setup('item')
  // Each node owns a unique trim below the packing threshold.
  const trims = meshes.map((mesh) => {
    const trim = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    mesh.add(trim)
    return trim
  })
  const camera = new PerspectiveCamera()
  const draw = () => runBatchFrame(() => {}, wakeRef, camera)
  draw()
  now += 181
  draw()
  const before = getNodeBatchStats()
  expect(before.nodes).toBe(4)
  const batch = batches(root)[0]!
  const packed = batch.geometry
  useViewer.setState({ walkthroughMode: true })
  camera.position.z = 15
  draw()
  now += 3000
  draw()
  for (const id of ['item_0', 'item_1', null, 'item_0', null]) {
    useViewer.setState({ hoveredId: id } as never)
    now += 16
    camera.position.x += 0.1
    draw()
    expect(getNodeBatchStats()).toEqual(before)
    expect(batch.geometry).toBe(packed)
    expect(batch.userData.visibleSlices).toBe(id ? 3 : 4)
    for (const [i, mesh] of meshes.entries()) {
      expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(id === `item_${i}`)
      expect(trims[i]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    }
  }
  now += 3000
  useViewer.setState({ walkthroughMode: false })
  draw()
  expect(getNodeBatchStats()).toEqual(before)
  expect(wakeRef.current).toBeNull()
})

test('a late Walk arrival packs the loose trim without exposing or repacking its siblings', () => {
  const { root, meshes } = setup('item')
  const trim = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  meshes[0]!.add(trim)
  settle()
  const original = batches(root)[0]!
  const before = getNodeBatchStats()
  useViewer.setState({ walkthroughMode: true })
  useScene.getState().dirtyNodes.add('item_0' as never)
  captureChangedNodes()
  useScene.getState().dirtyNodes.clear()
  now += 3000
  frame()
  expect(getNodeBatchStats()).toEqual(before)
  const late = new Mesh(new BoxGeometry(), trim.material)
  late.userData.itemModelSettled = true
  root.add(late)
  sceneRegistry.nodes.set('item_late', late)
  sceneRegistry.byType.item!.add('item_late')
  useScene.setState({
    nodes: {
      ...useScene.getState().nodes,
      item_late: {
        id: 'item_late',
        type: 'item',
        parentId: 'level_test',
        visible: true,
        children: [],
      },
    },
  } as never)
  frame()
  expect(getNodeBatchStats()).toEqual(before)
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(trim.layers.isEnabled(SCENE_LAYER)).toBe(true)
  now += 181
  frame()
  expect(getNodeBatchStats()).toMatchObject({
    nodes: 5,
    releases: before.releases,
    joins: before.joins + 2,
    instances: 6,
  })
  expect(batches(root)[0]).toBe(original)
  expect(original.userData.visibleSlices).toBe(4)
  expect(trim.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(late.layers.isEnabled(SCENE_LAYER)).toBe(false)
  useViewer.setState({ hoveredId: 'item_0' })
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(trim.layers.isEnabled(SCENE_LAYER)).toBe(true)
  useViewer.setState({ hoveredId: null })
  frame()
  expect(getNodeBatchStats().releases).toBe(before.releases)
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(trim.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test('rechecking a partial node keeps its packed meshes and offers a loose one again once repainted', () => {
  const { root, meshes, material } = setup('item')
  const trim = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  meshes[0]!.add(trim)
  settle()
  const before = getNodeBatchStats()
  expect(before).toMatchObject({ nodes: 4, instances: 4 })
  const recheck = () => {
    useScene.getState().dirtyNodes.add('item_0' as AnyNodeId)
    captureChangedNodes()
    useScene.getState().dirtyNodes.clear()
    settle()
  }
  recheck()
  expect(getNodeBatchStats()).toEqual(before)
  expect(trim.layers.isEnabled(SCENE_LAYER)).toBe(true)

  trim.material = material
  recheck()
  expect(getNodeBatchStats()).toMatchObject({ nodes: 4, instances: 5, releases: before.releases })
  expect(batches(root)).toHaveLength(1)
  for (const mesh of [meshes[0]!, trim]) expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test('a Walk host loans its carried meshes together and a real partial edit still releases', () => {
  const { meshes } = setup('item')
  const host = meshes[0]!
  const child = meshes[1]!
  host.add(child)
  child.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial()))
  patchNodes((node) =>
    node.id === 'item_0'
      ? ({ children: ['item_1'] } as never)
      : node.id === 'item_1'
        ? ({ parentId: 'item_0' } as never)
        : null,
  )
  settle()
  const before = getNodeBatchStats()
  expect(before.nodes).toBe(4)
  useViewer.setState({ walkthroughMode: true, hoveredId: 'item_0' })
  frame()
  for (const mesh of [host, child]) expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(getNodeBatchStats()).toEqual(before)
  useViewer.setState({ hoveredId: null })
  frame()
  for (const mesh of [host, child]) expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(getNodeBatchStats()).toEqual(before)
  child.position.x = 2
  useScene.getState().dirtyNodes.add('item_1' as never)
  captureChangedNodes()
  useScene.getState().dirtyNodes.clear()
  frame()
  expect(child.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(getNodeBatchStats().releases).toBe(before.releases + 1)
  settle()
  expect(child.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test('Walk temporarily shows watched plugin sources while real transform drift still stands down', () => {
  const kind = 'test:lamp'
  nodeRegistry._register({
    kind,
    schemaVersion: 1,
    capabilities: { batchable: { scope: 'level', watched: true } },
    renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
  } as never)
  sceneRegistry.byType[kind] ??= new Set()
  const { meshes } = setup(kind)
  settle()
  const before = getNodeBatchStats()
  expect(before.nodes).toBe(4)
  useViewer.setState({ walkthroughMode: true, hoveredId: 'test:lamp_0' } as never)
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  useViewer.setState({ hoveredId: null })
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(getNodeBatchStats()).toEqual(before)
  meshes[0]!.position.x = 2
  frame()
  expect(getNodeBatchStats().releases).toBe(before.releases + 1)
})

test('a source edited under a Walk outline cannot return to its old packed pose', () => {
  const { root, meshes } = setup('item')
  settle()
  useViewer.setState({ walkthroughMode: true, hoveredId: 'item_1' })
  frame()
  meshes[1]!.position.x = 7
  useViewer.setState({ hoveredId: null })
  frame()
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(batches(root)[0]!.userData.visibleSlices).toBe(3)
  settle()
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(batches(root)[0]!.geometry.boundingBox!.max.x).toBe(7.5)
})

test('external selection releases sources for outline masks and reoffers after clearing', () => {
  const { meshes } = setup()
  settle()
  useViewer.setState({ externalSelectedIds: ['ceiling_1'] } as never)
  expect(collectTintedNodes(new Set(['ceiling_1']))).toEqual(new Set(['ceiling_1']))
  frame()
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  useViewer.setState({ externalSelectedIds: [] })
  settle()
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test("an item's instanced repeats join as one packed geometry drawn at every copy", () => {
  const { root, meshes, material } = setup('item', 2)
  const posts = new InstancedMesh(new BoxGeometry(0.1, 1, 0.1), material, 3)
  for (let i = 0; i < 3; i++) posts.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0))
  meshes[0]!.add(posts)
  const tinted = new InstancedMesh(new BoxGeometry(), material, 2)
  tinted.setColorAt(0, new Color(1, 0, 0))
  meshes[1]!.add(tinted)
  meshes[0]!.position.set(0, 0, 5)
  root.updateMatrixWorld(true)

  const entries = candidate('item_0').entries.filter((entry) => entry.mesh === posts)
  expect(entries.map((entry) => entry.matrixInLevel.elements.slice(12, 15))).toEqual([
    [0, 0, 5],
    [1, 0, 5],
    [2, 0, 5],
  ])
  // Per-copy colours cannot ride in a batch: that mesh keeps drawing itself.
  expect(candidate('item_1').entries.some((entry) => entry.mesh === tinted)).toBe(false)

  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join([candidate('item_0'), candidate('item_1')], 1)
  const packed = batches(root).find((batch) => batch.instanceCount === 5)
  expect(packed).toBeDefined()
})

test('a node still revealing draws itself, then joins once the reveal ends', () => {
  const { meshes } = setup('item', 4)
  let rising = true
  const revealing = spyOn(viewerExports, 'isNodeRevealing').mockImplementation(
    (id) => rising && id === 'item_3',
  )
  try {
    settle()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(meshes[3]!.layers.isEnabled(SCENE_LAYER)).toBe(true)

    rising = false
    settle()
    expect(meshes[3]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  } finally {
    revealing.mockRestore()
  }
})

test.each(['item', 'door', 'window', 'ceiling', 'slab', 'column'])(
  'a batched %s whose reverse play begins draws itself again, and stays out until it is gone',
  (kind) => {
    const { meshes } = setup(kind, 4)
    if (kind === 'door' || kind === 'window') {
      // An opening belongs to its wall; its level is the wall's.
      const ids = meshes.map((_, index) => `${kind}_${index}`)
      const nodes = useScene.getState().nodes
      useScene.setState({
        nodes: {
          ...nodes,
          wall_host: {
            id: 'wall_host',
            type: 'wall',
            containedIn: 'level_test',
            shapeSource: { kind: 'native', recipeId: 'wall' },
            start: [0, 0],
            end: [8, 0],
            links: [],
            params: {},
            parentId: 'level_test',
            visible: true,
            children: ids,
          },
          ...Object.fromEntries(
            ids.map((id) => [id, { ...nodes[id as AnyNodeId], parentId: 'wall_host' }]),
          ),
        },
      } as never)
      // Rehosting projects the wall attachment and dirties the rebuilt
      // openings. The fixture supplies the finished meshes itself.
      for (const id of [...ids, 'wall_host']) useScene.getState().clearDirty(id as AnyNodeId)
    }
    settle()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    let going = true
    const revealing = spyOn(viewerExports, 'isNodeRevealing').mockImplementation(
      (id) => going && id === `${kind}_0`,
    )
    try {
      frame()
      // Its own meshes get the reverse play's pose; the batch copy would stay whole until the host took it out.
      expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
      settle()
      expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)

      going = false
      settle()
      expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    } finally {
      revealing.mockRestore()
    }
  },
)

test('items retain loading, animation, transparency, hidden-hitbox and dirty-rejoin guards', () => {
  const { meshes } = setup('item')
  meshes[0]!.userData.itemModelSettled = false
  expect(collectBatchCandidate('item_0')).toBeNull()
  meshes[0]!.userData.itemModelSettled = true
  meshes[0]!.userData.itemHasAnimations = true
  expect(candidate('item_0').entries).toHaveLength(1)
  meshes[0]!.userData.itemHasAnimations = false
  meshes[0]!.material = new MeshBasicMaterial({ transparent: true })
  expect(collectBatchCandidate('item_0')).toBeNull()
  meshes[0]!.material = new MeshBasicMaterial({ visible: false })
  expect(collectBatchCandidate('item_0')).toBeNull()
  meshes[0]!.material = meshes[1]!.material
  settle()
  // A dirty mark without any geometry, material, visibility or transform change keeps the item batched.
  useScene.getState().dirtyNodes.add('item_0' as never)
  captureChangedNodes()
  useScene.getState().dirtyNodes.clear()
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  // An actual transform change releases the item and rejoins after the quiet window.
  meshes[0]!.position.x = 1
  useScene.getState().dirtyNodes.add('item_0' as never)
  captureChangedNodes()
  useScene.getState().dirtyNodes.clear()
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  useViewer.setState({ hoveredId: 'item_0' } as never)
  frame()
  itemClipRegistry.set('item_0', [] as never)
  expect(candidate('item_0').entries).toHaveLength(1)
  itemClipRegistry.delete('item_0')
})

test('emissive draws span authored parts while picks keep their slot and part ancestry', () => {
  const { root, meshes } = setup('item', 1)
  const host = meshes[0]!
  host.material.visible = false
  const glow = new MeshStandardMaterial({ emissive: 0xffaa44 })
  const geometry = new BoxGeometry()
  const sources = Array.from({ length: 219 }, (_, index) => {
    const part = new Group()
    part.userData.pascal = { part: 'fixture-' + index }
    const mesh = new Mesh(geometry, glow)
    mesh.userData.slotId = 'lights'
    part.position.x = index * 2
    host.add(part)
    part.add(mesh)
    return mesh
  })
  settle()
  expect(batches(root)).toHaveLength(1)
  expect(batches(root)[0]!.instanceCount).toBe(sources.length)
  expect(sources.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  const ray = new Raycaster(new Vector3(12, 0, 3), new Vector3(0, 0, -1))
  setSurfaceRaycastLayers(ray.layers)
  const hit = ray.intersectObjects(sources, false)[0]!
  expect(hit.object.userData.slotId).toBe('lights')
  expect(hit.object.parent!.userData.pascal.part).toBe('fixture-6')
  releaseFromBatch('item_0')
  expect(sources.every((mesh) => mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  expect(batches(root)[0]!.visible).toBe(false)
})

test.each(['site', 'building'])(
  'idle clips and nested items share the %s batch until playback',
  (type) => {
    const { root, meshes } = setup('item')
    const nodes = useScene.getState().nodes
    const rootId = type + '_test'
    sceneRegistry.nodes.set(rootId, root)
    meshes[0]!.add(meshes[1]!)
    useScene.setState({
      nodes: {
        ...nodes,
        [rootId]: { id: rootId, type },
        ...Object.fromEntries(
          meshes.map((_, i) => {
            const id = 'item_' + i
            return [
              id,
              {
                ...nodes[id],
                parentId: i === 1 ? 'item_0' : rootId,
                children: i === 0 ? ['item_1'] : [],
              },
            ]
          }),
        ),
      },
    } as never)
    const nested = useScene.getState().nodes
    useScene.setState({
      nodes: { ...nested, item_0: { ...nested.item_0, visible: false } },
    } as never)
    expect(collectBatchCandidate('item_1')).toBeNull()
    useScene.setState({ nodes: nested })
    useLiveTransforms.getState().set('item_0', { position: [1, 0, 0], rotation: 0 })
    expect(collectBatchCandidate('item_1')).toBeNull()
    useLiveTransforms.getState().clear('item_0')
    expect(candidate('item_1').levelId).toBe(rootId)
    const sourceVisibility = () => meshes.map((mesh) => mesh.layers.isEnabled(SCENE_LAYER))
    settle()
    expect(sourceVisibility()).toEqual([false, false, false, false])
    try {
      setItemAnimationActive('item_0', true)
      expect(sourceVisibility()).toEqual([true, true, false, false])
      settle()
      expect(collectBatchCandidate('item_1')).toBeNull()
      meshes[1]!.position.y = 3
    } finally {
      setItemAnimationActive('item_0', false)
    }
    expect(candidate('item_1').entries[0]!.matrixInLevel.elements[13]).toBe(3)
    settle()
    expect(sourceVisibility()).toEqual([false, false, false, false])
  },
)

test.each(['door', 'window'])(
  '%s retains host tint/override and active-animation exclusions',
  (kind) => {
    setup(kind)
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        wall_host: {
          id: 'wall_host',
          type: 'wall',
          containedIn: 'level_test',
          shapeSource: { kind: 'native', recipeId: 'wall' },
          start: [0, 0],
          end: [8, 0],
          links: [],
          params: {},
          parentId: 'level_test',
          visible: true,
          children: [`${kind}_0`],
        },
        [`${kind}_0`]: { ...useScene.getState().nodes[`${kind}_0`], parentId: 'wall_host' },
      },
    } as never)
    expect(candidate(`${kind}_0`).levelId).toBe('level_test')
    useViewer.setState({ externalSelectedIds: ['wall_host'] } as never)
    expect(collectTintedNodes(new Set([`${kind}_0`]))).toEqual(new Set([`${kind}_0`]))
    useLiveNodeOverrides.getState().set('wall_host', { visible: true } as Partial<AnyNode>)
    expect(collectBatchCandidate(`${kind}_0`)).toBeNull()
    useLiveNodeOverrides.getState().clearAll()
    useInteractive.setState({ [`${kind}Animations`]: { [`${kind}_0`]: {} } } as never)
    expect(collectBatchCandidate(`${kind}_0`)).toBeNull()
  },
)

test('paint interaction apply then drop ends every fan-out hold without restoring committed materials', () => {
  const { meshes } = setup()
  settle()
  const targets = ['ceiling_0', 'ceiling_1', 'ceiling_2'].map((nodeId) => ({
    nodeId,
    role: 'surface',
  }))
  const owner = createPaintPreviewOwner()
  let interaction = owner.wrap({
    key: 'all-matching',
    preview: () =>
      combinePaintPreviews(
        targets.map(
          ({ nodeId, role }) =>
            ceilingPaint.applyPreview({
              node: useScene.getState().nodes[nodeId]!,
              root: sceneRegistry.nodes.get(nodeId)!,
              role,
              material: { properties: { color: '#ff0000' } } as never,
              materialPreset: undefined,
            })!,
        ),
      ),
    apply: () =>
      commitPaintScopeFanout(
        targets as never,
        { properties: { color: '#ff0000' } } as never,
        undefined,
      ),
  })
  interaction!.preview!()
  const previewMaterials = meshes.slice(0, 3).map((mesh) => mesh.material)
  settle()
  expect(targets.every(({ nodeId }) => isSlotPaintPreviewActive(nodeId))).toBe(true)
  interaction!.apply!()
  interaction = null
  expect(targets.every(({ nodeId }) => !isSlotPaintPreviewActive(nodeId))).toBe(true)
  expect(meshes.slice(0, 3).map((mesh) => mesh.material)).toEqual(previewMaterials)
  captureChangedNodes()
  useScene.getState().dirtyNodes.clear()
  settle()
  expect(meshes.slice(0, 3).every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
})

test('same-size surface rebuild replaces its reserved slot without growing used or rebuilding', () => {
  const { root, meshes } = setup('slab')
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`slab_${i}`)),
    1,
  )
  const batch = batches(root)[0]!
  const geometry = batch.geometry
  const indices = geometry.index!.array.slice()
  const bytes = store.stats().geometryBytesCopied
  store.release('slab_0')
  meshes[0]!.geometry = new BoxGeometry(2, 1, 1)
  store.join([candidate('slab_0')], 1)
  expect(batches(root)[0]).toBe(batch)
  expect(batch.geometry).toBe(geometry)
  expect(geometry.index!.array).toEqual(indices)
  expect(geometry.boundingBox!.max.x).toBe(1)
  expect(store.stats().overflowRebuilds).toBe(0)
  expect(store.stats().geometryReplacements).toBe(1)
  expect(store.stats().geometryBytesCopied).toBeGreaterThan(bytes)
})

test('surface slot overflow rebuilds once from live reservations, reclaiming released allocations', () => {
  const { root, meshes } = setup('slab', 12)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`slab_${i}`)),
    1,
  )
  const old = batches(root)[0]!.geometry
  const dispose = spyOn(old, 'dispose')
  for (let i = 0; i < 11; i++) store.release(`slab_${i}`)
  meshes[0]!.geometry = new BoxGeometry(2, 1, 1, 32, 32, 32)
  store.join([candidate('slab_0')], 1)
  const batch = batches(root)[0]!
  expect(batch.geometry).not.toBe(old)
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(store.stats().overflowRebuilds).toBe(1)
  const liveVertices =
    meshes[0]!.geometry.attributes.position!.count + meshes[11]!.geometry.attributes.position!.count
  const liveIndices = meshes[0]!.geometry.index!.count + meshes[11]!.geometry.index!.count
  expect(batch.geometry.drawRange).toEqual({ start: 0, count: liveIndices })
  const used = batch.geometry.index!.array.subarray(0, liveIndices)
  expect(Math.max(...used)).toBe(liveVertices)
  expect(used.every((index) => index > 0)).toBe(true)
  expect(batch.geometry.attributes.position!.count).toBeGreaterThan(liveVertices + 1)
  expect(batch.instanceCount).toBe(2)
})

test('a resized hidden slice appends without reviving its old indices', () => {
  const { root, meshes } = setup('slab', 3)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`slab_${i}`)),
    1,
  )
  const geometry = batches(root)[0]!.geometry
  const oldTail = geometry.drawRange.count
  const oldCount = meshes[0]!.geometry.index!.count
  const preserved = geometry.index!.array.slice(oldCount, oldTail)
  store.setVisibility((id) => id !== 'slab_0')
  store.release('slab_0')
  meshes[0]!.geometry = new BoxGeometry(2, 1, 1, 2, 2, 2)
  store.join([candidate('slab_0')], 1)
  expect(batches(root)[0]!.geometry).toBe(geometry)
  const tail = oldTail + meshes[0]!.geometry.index!.count
  expect(geometry.drawRange.count).toBe(tail)
  const indices = geometry.index!.array
  expect(indices.subarray(oldTail, tail).every((id) => id === 0)).toBe(true)
  store.setVisibility(null)
  expect(indices.subarray(0, oldCount).every((id) => id === 0)).toBe(true)
  expect(indices.subarray(oldCount, oldTail)).toEqual(preserved)
  expect(indices.subarray(oldTail, tail).every((id) => id > 0)).toBe(true)
  expect(store.stats()).toMatchObject({
    instances: 3,
    geometryReplacements: 1,
    overflowRebuilds: 0,
  })
})

test('a grouped material spill leaves the staged tail unpublished and available to the next mesh', () => {
  const { root } = setup('slab', 3)
  const store = new NodeBatchStore(() => root, 300_000)
  stores.push(store)
  store.join([candidate('slab_0')], 1)
  const geometry = batches(root)[0]!.geometry
  const stats = store.stats()
  const count = geometry.drawRange.count
  const group = candidate('slab_1')
  group.entries.push({
    ...group.entries[0]!,
    partIndex: 1,
    material: new MeshBasicMaterial(),
    geometry: new BoxGeometry(1, 1, 1, 64, 64, 64),
  })
  const warning = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(store.join([group], 1)).toEqual([])
    expect(warning.mock.calls[0]?.[1]).toMatchObject({ reason: 'budget' })
    expect(geometry.drawRange.count).toBe(count)
    expect(geometry.index!.updateRanges).toHaveLength(0)
    expect(store.stats()).toEqual(stats)
    const next = candidate('slab_2')
    expect(store.join([next], 1)).toEqual(next.entries)
    expect(geometry.drawRange.count).toBe(2 * count)
    expect(geometry.index!.array.subarray(count, 2 * count).every((index) => index > 0)).toBe(true)
  } finally {
    warning.mockRestore()
  }
})

test('96 arrival waves append only their payload and upload only their new component ranges', () => {
  const { root, meshes } = setup('slab', 97)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join([candidate('slab_0')], 1)
  const geometry = batches(root)[0]!.geometry
  const source = meshes[0]!.geometry
  const indices = source.index!.count
  const vertices = source.getAttribute('position').count
  const payload =
    indices * 4 + Object.values(source.attributes).reduce((n, a) => n + a.count * a.itemSize * 4, 0)
  const dispose = spyOn(geometry, 'dispose')
  for (let wave = 1; wave <= 96; wave++) {
    const next = candidate(`slab_${wave}`)
    expect(store.join([next], 1)).toEqual(next.entries)
    expect(batches(root)[0]!.geometry).toBe(geometry)
    expect(geometry.drawRange).toEqual({ start: 0, count: (wave + 1) * indices })
    for (const attribute of Object.values(geometry.attributes)) {
      const attr = attribute as BufferAttribute
      expect(attr.updateRanges).toEqual([
        { start: (1 + wave * vertices) * attr.itemSize, count: vertices * attr.itemSize },
      ])
      attr.clearUpdateRanges()
    }
    const index = geometry.index!
    expect(index.updateRanges).toEqual([{ start: wave * indices, count: indices }])
    index.clearUpdateRanges()
    expect(index.getX(wave * indices)).toBe(1 + wave * vertices + source.index!.getX(0))
    expect(store.stats()).toMatchObject({
      overflowRebuilds: 0,
      geometryBytesCopied: (wave + 1) * payload,
    })
  }
  expect(dispose).not.toHaveBeenCalled()
})

test('N releases in a frame hide each slice once and publish stats once', () => {
  const { root, meshes } = setup('slab', 20)
  settle()
  const batch = batches(root)[0]!
  const hideSlice = spyOn(batch.geometry.index!, 'addUpdateRange')
  const publish = spyOn(viewerExports, 'publishPerfBatchStats')
  const flush = spyOn(NodeBatchStore.prototype, 'flushReleases')
  useLiveTransforms.getState().set('slab_0', { position: [1, 0, 0], rotation: 0 })
  for (let i = 0; i < 15; i++) {
    if (i > 0) meshes[i]!.geometry = new BoxGeometry(2, 1, 1)
    useScene.getState().dirtyNodes.add(`slab_${i}` as never)
  }
  captureChangedNodes()
  useScene.getState().dirtyNodes.clear()
  frame()
  expect(flush).toHaveBeenCalledTimes(1)
  expect(hideSlice).toHaveBeenCalledTimes(15)
  expect(batch.instanceCount).toBe(5)
  expect(publish).toHaveBeenCalledTimes(1)
  expect(publish.mock.calls[0]![0].instances).toBe(5)
  hideSlice.mockRestore()
  publish.mockRestore()
  flush.mockRestore()
})

test('the storey measures its batch as it stands after a node is deleted', () => {
  const { root, meshes } = setup('column')
  ;[0, 2, 4, 100].forEach((x, index) => {
    meshes[index]!.position.x = x
  })
  root.updateMatrixWorld(true)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`column_${i}`)),
    1,
  )
  expect(viewerExports.worldBounds(root).max.x).toBe(100.5)
  store.release('column_3')
  store.flushReleases()
  root.remove(meshes[3]!)
  sceneRegistry.nodes.delete('column_3')
  expect(viewerExports.worldBounds(root).max.x).toBe(4.5)
})

test('empty container survives until quiet, is reused by a rejoin, and expires if unused', () => {
  const { root } = setup('slab', 1)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join([candidate('slab_0')], 1)
  const batch = batches(root)[0]!
  store.release('slab_0')
  store.flushReleases()
  now = 179
  store.pruneEmpty()
  expect(batches(root)[0]).toBe(batch)
  now = 181
  store.join([candidate('slab_0')], 3)
  store.pruneEmpty()
  expect(batches(root)[0]).toBe(batch)
  expect(store.stats().overflowRebuilds).toBe(0)
  store.release('slab_0')
  store.flushReleases()
  now += 181
  store.pruneEmpty()
  expect(batches(root)).toHaveLength(0)
})

test('committed releases dispose unused containers without a drag quiet window', () => {
  const { root } = setup('slab', 1)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join([candidate('slab_0')], 1)
  const original = batches(root)[0]
  store.release('slab_0')
  store.flushReleases()
  expect(store.pruneEmpty(now, new Set(), now + 20, 0)).toBe(true)
  expect(batches(root)[0]).toBe(original)
  now += 32
  expect(store.pruneEmpty(now, new Set(), 20, 0)).toBe(false)
  expect(batches(root)).toHaveLength(0)
})

test('level surfaces join as soon as the committed wall queue drains', () => {
  const { root, meshes } = setup('slab', 6)
  const level2 = new Group()
  sceneRegistry.nodes.set('level_second', level2)
  sceneRegistry.byType.level!.add('level_second')
  const nodes = {
    ...useScene.getState().nodes,
    wall_drag: {
      id: 'wall_drag',
      type: 'wall',
      containedIn: 'level_test',
      shapeSource: { kind: 'native', recipeId: 'wall' },
      start: [0, 0],
      end: [8, 0],
      links: [],
      params: {},
      parentId: 'level_test',
      children: [],
    },
    level_second: { id: 'level_second', type: 'level', children: [] },
  } as Record<string, any>
  for (let i = 3; i < 6; i++) {
    level2.add(meshes[i]!)
    nodes[`slab_${i}`] = { ...nodes[`slab_${i}`], parentId: 'level_second' }
  }
  useScene.setState({ nodes } as never)
  settle()
  const join = spyOn(NodeBatchStore.prototype, 'join')
  let pending = 0
  const queue = spyOn(viewerExports, 'getPendingWallCount').mockImplementation(() => pending)
  useLiveNodeOverrides.getState().set('wall_drag', { visible: true } as Partial<AnyNode>)
  for (const [index, id] of [
    [0, 'slab_0'],
    [1, 'slab_1'],
    [3, 'slab_3'],
  ] as const) {
    meshes[index]!.geometry = new BoxGeometry(2, 1, 1)
    useScene.getState().dirtyNodes.add(id as never)
  }
  captureChangedNodes()
  useScene.getState().dirtyNodes.clear()
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(meshes[2]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(meshes[3]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(batches(root)[0]!.instanceCount).toBe(1)
  pending = 2
  now += 20_000
  notifyUserEditCommitted()
  now += 181
  notifyUserEditCommitted()
  useLiveNodeOverrides.getState().clearAll()
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(wakeRef.current).toBeNull()
  pending = 0
  join.mockClear()
  now += 16
  frame()
  expect(meshes.slice(0, 3).every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  expect(join).toHaveBeenCalledTimes(1)
  expect(join.mock.calls[0]![0].map(({ nodeId }) => nodeId)).toEqual(['slab_0', 'slab_1'])
  join.mockRestore()
  queue.mockRestore()
})

test('superseded, cancelled and failed paint interactions end holds once without ending a newer owner', () => {
  setup()
  let restored = 0
  const paint = createSlotPaintCapability({
    resolveRole: () => 'surface',
    applyPreview: () => () => {
      restored++
    },
  })
  const owner = createPaintPreviewOwner()
  const interaction = (key: string, apply = () => {}) =>
    owner.wrap({
      key,
      apply,
      preview: () =>
        combinePaintPreviews([
          paint.applyPreview({
            node: useScene.getState().nodes.ceiling_0!,
            root: sceneRegistry.nodes.get('ceiling_0')!,
            role: 'surface',
            material: undefined,
            materialPreset: undefined,
          })!,
        ]),
    })!
  const first = interaction('first')
  const cancelFirst = first.preview!()!
  const second = interaction('second')
  const cancelSecond = second.preview!()!
  expect(restored).toBe(1)
  cancelFirst()
  expect(isSlotPaintPreviewActive('ceiling_0')).toBe(true)
  second.apply!()
  cancelSecond()
  expect(restored).toBe(1)
  expect(isSlotPaintPreviewActive('ceiling_0')).toBe(false)
  const cancel = interaction('cancel').preview!()!
  cancel()
  cancel()
  expect(restored).toBe(2)
  expect(isSlotPaintPreviewActive('ceiling_0')).toBe(false)
  const failed = interaction('failed', () => {
    throw new Error('commit failed')
  })
  failed.preview!()
  expect(() => failed.apply!()).toThrow('commit failed')
  expect(restored).toBe(2)
  expect(isSlotPaintPreviewActive('ceiling_0')).toBe(false)
})

test('deleting the last members coalesces empty containers and cancels the pending wake', () => {
  const { root } = setup('slab', 3)
  settle()
  const batch = batches(root)[0]!
  const timer = setTimeout(() => {}, 10_000)
  wakeRef.current = timer
  const clear = spyOn(globalThis, 'clearTimeout')
  for (let i = 0; i < 3; i++) {
    sceneRegistry.nodes.delete(`slab_${i}`)
    sceneRegistry.byType.slab!.delete(`slab_${i}`)
  }
  frame()
  expect(batch.instanceCount).toBe(0)
  now += 181
  frame()
  expect(batches(root)).toHaveLength(0)
  expect(wakeRef.current).toBeNull()
  expect(clear).toHaveBeenCalledWith(timer)
  clear.mockRestore()
})

test('level remount releases orphaned draws and restores sources before collecting replacement batches', () => {
  const { root, meshes } = setup('slab')
  settle()
  const replacement = new Group()
  replacement.add(...meshes)
  sceneRegistry.nodes.set('level_test', replacement)
  frame()
  expect(batches(root)).toHaveLength(0)
  expect(meshes.every((mesh) => mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  settle()
  expect(batches(replacement)).toHaveLength(1)
  expect(meshes.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
})

test('detaching one material batch restores every source of its nodes before rejoining', () => {
  const { root, meshes } = setup('item')
  const trimMaterial = new MeshBasicMaterial({ color: '#770000' })
  const trim = meshes.map((mesh) => {
    const child = new Mesh(new BoxGeometry(), trimMaterial)
    mesh.add(child)
    return child
  })
  const sources = [...meshes, ...trim]
  settle()
  expect(batches(root)).toHaveLength(2)
  expect(sources.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  batches(root)[0]!.removeFromParent()
  frame()
  expect(sources.every((mesh) => mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  expect(batches(root).every((batch) => batch.instanceCount === 0)).toBe(true)
  settle()
  expect(batches(root).map((batch) => batch.instanceCount)).toEqual([meshes.length, trim.length])
  expect(sources.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
})

test('a rejected paint transaction rolls back the scene and releases every preview hold', () => {
  const { meshes } = setup()
  const targets = ['ceiling_0', 'ceiling_1', 'ceiling_2'].map((nodeId) => ({
    nodeId,
    role: 'surface',
  }))
  const interaction = createPaintPreviewOwner().wrap({
    key: 'fan-out',
    preview: () =>
      combinePaintPreviews(
        targets.map(
          ({ nodeId, role }) =>
            ceilingPaint.applyPreview({
              node: useScene.getState().nodes[nodeId]!,
              root: sceneRegistry.nodes.get(nodeId)!,
              role,
              material: { properties: { color: '#ff0000' } } as never,
              materialPreset: undefined,
            })!,
        ),
      ),
    apply: () => commitPaintScopeFanout(targets as never, undefined, 'library:test/finish'),
  })!
  const cancel = interaction.preview!()!
  const previews = meshes.slice(0, 3).map((mesh) => mesh.material)
  const before = useScene.getState().nodes
  const failure = new Error('subscriber rejected staged write')
  const unsubscribeScene = useScene.subscribe((state, previous) => {
    if (state.nodes !== previous.nodes) throw failure
  })
  try {
    expect(() => interaction.apply!()).toThrow(failure)
  } finally {
    unsubscribeScene()
  }
  cancel()
  for (const { nodeId } of targets) {
    expect(useScene.getState().nodes[nodeId]).toBe(before[nodeId])
    expect(isSlotPaintPreviewActive(nodeId)).toBe(false)
    expect(useScene.getState().dirtyNodes.has(nodeId as never)).toBe(true)
  }
  expect(meshes.slice(0, 3).map((mesh) => mesh.material)).toEqual(previews)
})

test('a throwing preview listener rolls back its hold before preview creation', () => {
  setup()
  const unsubscribePreview = subscribeSlotPaintPreviews(() => {
    throw new Error('preview listener failed')
  })
  let applied = false
  const paint = createSlotPaintCapability({
    resolveRole: () => 'surface',
    applyPreview: () => {
      applied = true
      return () => {}
    },
  })
  try {
    expect(() =>
      paint.applyPreview({
        node: useScene.getState().nodes.ceiling_0!,
        root: sceneRegistry.nodes.get('ceiling_0')!,
        role: 'surface',
        material: undefined,
        materialPreset: undefined,
      }),
    ).toThrow('preview listener failed')
    expect(isSlotPaintPreviewActive('ceiling_0')).toBe(false)
    expect(applied).toBe(false)
  } finally {
    unsubscribePreview()
  }
})

test.each([true, false])(
  'dirty hosts keep streaming joins coalesced until quiet (initial build = %s)',
  async (initial) => {
    const { root } = setup('item')
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        wall_host: WallNode.parse({
          id: 'wall_host',
          parentId: 'level_test',
          start: [0, 0],
          end: [4, 0],
          children: ['door_hosted'],
        }),
        door_hosted: DoorNode.parse({
          id: 'door_hosted',
          parentId: 'wall_host',
          wallId: 'wall_host',
          position: [2, 1, 0],
        }),
      },
    } as never)
    // Keep the fixture's batchable child registered while its real host compiles.
    const { mountCompiler } = await import('../../__tests__/compiled-scene')
    const { wallRenderDefinition } = await import('../../wall/definition.render')
    const { createElement } = await import('react')
    nodeRegistry._register(wallRenderDefinition)
    const view = await mountCompiler(createElement('group'))
    const cancel = globalThis.cancelAnimationFrame
    globalThis.cancelAnimationFrame ??= () => {}
    try {
      if (!initial) await view.settle()
      expect(viewerExports.getPendingWallRebuildCount() > 0).toBe(initial)
      frame()
      for (const time of [100, 200, 300]) {
        now = time
        useScene.getState().dirtyNodes.add('wall_host' as never)
        captureChangedNodes()
        useScene.getState().dirtyNodes.clear()
        frame()
        expect(batches(root)).toHaveLength(0)
      }
      now = 316
      frame()
      expect(batches(root)).toHaveLength(0)
      now = 481
      frame()
      expect(batches(root)).toHaveLength(1)
      await view.settle()
      expect(viewerExports.getPendingWallRebuildCount()).toBe(0)
    } finally {
      try {
        await view.renderer.unmount()
      } finally {
        if (!cancel) Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
      }
    }
  },
)

function patchNodes(patch: (node: AnyNode) => Partial<AnyNode> | null) {
  const nodes = useScene.getState().nodes
  useScene.setState({
    nodes: Object.fromEntries(
      Object.entries(nodes).map(([id, node]) => [id, { ...node, ...patch(node as AnyNode) }]),
    ),
  } as never)
}

test('procedural items batch while static; a playing motion or part lights draw themselves', () => {
  registerBatchable({ 'procedural-item': proceduralItemDefinition.capabilities.batchable! })
  const { meshes } = setup('procedural-item', 5)
  // Part lights clone their emissive slot per node; mounted items move with their host.
  patchNodes((node) =>
    node.type !== 'procedural-item'
      ? null
      : node.id === 'procedural-item_1'
        ? ({ recipe: { parts: [{ id: 'bulb', light: { color: '#ffffff' } }] } } as never)
        : node.id === 'procedural-item_2'
          ? ({ parentId: 'item_host', recipe: { parts: [{ id: 'body' }] } } as never)
          : ({ recipe: { parts: [{ id: 'body' }] } } as never),
  )
  expect(collectBatchCandidate('procedural-item_1')).toBeNull()
  expect(collectBatchCandidate('procedural-item_2')).toBeNull()
  settle()
  expect(meshes.map((mesh) => mesh.layers.isEnabled(SCENE_LAYER))).toEqual([
    false,
    true,
    true,
    false,
    false,
  ])

  // A motion starting inside a frame reveals the sources at once and keeps them out while it plays.
  setProceduralMotionPlaying('procedural-item_0', true)
  releaseFromBatch('procedural-item_0')
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  setProceduralMotionPlaying('procedural-item_0', false)
  releaseFromBatch('procedural-item_0')
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test.each(['block', 'imported-mesh'])(
  '%s batches immutable shapes and a rebuild leaves sibling allocations intact',
  (kind) => {
    registerBatchable({
      block: blockDefinition.capabilities.batchable!,
      'imported-mesh': importedMeshDefinition.capabilities.batchable!,
    })
    const { root, meshes, material } = setup(kind)
    const store = new NodeBatchStore(() => root)
    stores.push(store)
    store.join(
      meshes.map((_, i) => candidate(`${kind}_${i}`)),
      1,
    )
    expect(candidate(`${kind}_0`).entries[0]!.allocationKey).toBeUndefined()
    const siblingGeometry = meshes[1]!.geometry
    expect(batches(root)).toHaveLength(1)
    store.release(`${kind}_0`)
    meshes[0]!.geometry = new BoxGeometry()
    store.join([candidate(`${kind}_0`)], 1)
    expect(store.stats().geometryReplacements).toBe(0)
    expect(store.stats().instances).toBe(meshes.length)
    expect(meshes[1]!.geometry).toBe(siblingGeometry)
    expect(store.stats().overflowRebuilds).toBe(0)
    // Legacy array-material sources still retain their own draw.
    const legacy: Mesh = meshes[1]!
    legacy.material = [material, material]
    expect(collectBatchCandidate(`${kind}_1`)).toBeNull()
  },
)

test('single-slot and painted multi-slot blocks both join with their paint identities', () => {
  registerBatchable({ block: blockDefinition.capabilities.batchable! })
  const { root, meshes } = setup('block', 2)
  const plain = BlockNode.parse({ id: 'block_0', name: 'Plain' })
  const painted = BlockNode.parse({
    id: 'block_1',
    name: 'Painted',
    topology: {
      ...plain.topology,
      faces: plain.topology.faces.map((face, index) =>
        index === 0 ? { ...face, materialSlot: 'accent' } : face,
      ),
    },
    slotNames: { body: 'Body', accent: 'Accent' },
  })
  for (const [index, node] of [plain, painted].entries()) {
    const group = buildBlockGeometry(node)
    root.remove(meshes[index]!)
    root.add(group)
    sceneRegistry.nodes.set(node.id, group)
  }
  expect(candidate('block_0').entries).toHaveLength(1)
  const paintedCandidate = candidate('block_1')
  expect(paintedCandidate.entries).toHaveLength(2)
  expect(paintedCandidate.entries.map((entry) => entry.mesh.userData.slotId)).toEqual([
    'body',
    'accent',
  ])
})

test('two families in one material batch retain only the selected family without rejoining', () => {
  const { root } = setup('slab', 4)
  const definition = nodeRegistry.get('slab')!
  nodeRegistry._register({ ...definition, extensions: { 'pascal:viewer': { family: 'floors' } } })
  nodeRegistry._register({
    ...definition,
    kind: 'item',
    elementBase: false,
    extensions: { 'pascal:viewer': { family: 'items' } },
  })
  const nodes = useScene.getState().nodes
  useScene.setState({
    nodes: {
      ...nodes,
      slab_0: { ...nodes.slab_0, type: 'item' },
      slab_1: { ...nodes.slab_1, type: 'item' },
    },
  } as never)
  settle()
  const batch = batches(root)[0]!
  expect(batches(root)).toHaveLength(1)
  const visibleSlices = () =>
    [0, 1, 2, 3].map((id) =>
      batch.geometry.index!.array.subarray(id * 36, (id + 1) * 36).some((i) => i !== 0),
    )
  expect(visibleSlices()).toEqual([true, true, true, true])
  const geometry = batch.geometry
  useViewer.getState().setXrayFamily('items')
  expect(visibleSlices()).toEqual([true, true, false, false])
  const writes = spyOn(batch.geometry.index!, 'addUpdateRange')
  frame()
  frame()
  expect(writes).not.toHaveBeenCalled()
  writes.mockRestore()
  expect(batches(root)[0]).toBe(batch)
  expect(batch.geometry).toBe(geometry)
  expect(visibleSlices()).toEqual([true, true, false, false])
  useViewer.getState().setWalkthroughMode(true)
  frame()
  expect(visibleSlices()).toEqual([true, true, true, true])
  useViewer.getState().setWalkthroughMode(false)
  useViewer.getState().setXrayFamily(null)
  frame()
  expect(batches(root)[0]).toBe(batch)
  expect(visibleSlices()).toEqual([true, true, true, true])
})

test('batched containers keep per-object culling and draw sorting disabled across multi-camera WebGPU passes', () => {
  const { root } = setup('slab', 4)
  settle()
  const batch = batches(root)[0]!
  expect(batch.constructor).toBe(Mesh)
  expect(batch.frustumCulled).toBe(true)
  expect(batch.geometry.groups).toHaveLength(0)
})

test('deleting over half of a bucket compacts once and keeps the remaining indices drawable', () => {
  const { root, meshes } = setup('slab', 6)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`slab_${i}`)),
    1,
  )
  const batch = batches(root)[0]!
  const original = batch.geometry
  const indices = original.drawRange.count
  for (let i = 0; i < 3; i++) {
    store.release(`slab_${i}`)
    store.forgetReleased(`slab_${i}`)
  }
  store.flushReleases()
  expect(batch.geometry).toBe(original)
  store.release('slab_3')
  store.forgetReleased('slab_3')
  store.flushReleases()
  expect(original).not.toBe(batch.geometry)
  expect(batch.geometry.drawRange.count).toBe((indices * 2) / 6)
  expect(
    batch.geometry
      .index!.array.subarray(0, batch.geometry.drawRange.count)
      .every((i) => i > 0 && i < batch.geometry.getAttribute('position').count),
  ).toBe(true)
  expect(store.stats()).toMatchObject({ instances: 2, merged: 1, overflowRebuilds: 0 })
})

test('a pair of site-parented statics batches, releases on hover and rejoins', () => {
  const kind = 'test:bollard'
  registerBatchable({ [kind]: staticBatchable })
  sceneRegistry.byType[kind] ??= new Set()
  const siteRoot = new Group()
  sceneRegistry.nodes.set('site_test', siteRoot)
  sceneRegistry.byType.site!.add('site_test')
  const finish = new MeshBasicMaterial()
  const meshes = [0, 1].map((i) => {
    const id = `bollard_${i}`
    const mesh = new Mesh(new BoxGeometry(), finish)
    mesh.position.x = i * 3
    siteRoot.add(mesh)
    sceneRegistry.nodes.set(id, mesh)
    sceneRegistry.byType[kind]!.add(id)
    return mesh
  })
  useScene.setState({
    nodes: {
      site_test: { id: 'site_test', type: 'site', children: ['bollard_0', 'bollard_1'] },
      bollard_0: { id: 'bollard_0', type: kind, parentId: 'site_test', visible: true },
      bollard_1: { id: 'bollard_1', type: kind, parentId: 'site_test', visible: true },
    },
  } as never)

  expect(collectBatchCandidate('bollard_0')?.levelId).toBe('site_test')
  settle()
  expect(batches(siteRoot)).toHaveLength(1)
  expect(batches(siteRoot)[0]!.instanceCount).toBe(2)
  expect(meshes.every((m) => !m.layers.isEnabled(SCENE_LAYER))).toBe(true)

  useViewer.setState({ hoveredId: 'bollard_0' } as never)
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(false)

  useViewer.setState({ hoveredId: null } as never)
  settle()
  expect(meshes.every((m) => !m.layers.isEnabled(SCENE_LAYER))).toBe(true)
})

test('a shelf paint preview releases the batched target until it is restored', () => {
  unsubscribe()
  let wakes = 0
  unsubscribe = subscribeBatchInteractions(() => wakes++)
  registerBatchable({ shelf: shelfDefinition.capabilities.batchable! })
  const { meshes } = setup('shelf', 4)
  for (const mesh of meshes) Object.assign(mesh.userData, { __fromGeometry: true, slotId: 'body' })
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  const restore = shelfPaint.applyPreview({
    node: useScene.getState().nodes.shelf_0!,
    role: 'body',
    material: MaterialSchema.parse({ preset: 'custom', properties: { color: '#ff0000' } }),
    materialPreset: undefined,
    root: meshes[0]!,
  })
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(wakeRef.current).toBeNull()
  now += 10_000
  frame()
  expect(wakeRef.current).toBeNull()
  wakes = 0
  restore!()
  expect(wakes).toBeGreaterThan(0)
  expect(isSlotPaintPreviewActive('shelf_0')).toBe(false)
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test('a node hidden for a move preview stays out of the batch until its restore', () => {
  registerBatchable({ 'pipe-fitting': staticBatchable })
  const { root, meshes } = setup('pipe-fitting', 4)
  settle()
  const batch = batches(root)[0]!
  const restore = hideNodeForPreview('pipe-fitting_0')
  expect(meshes[0]!.visible).toBe(false)
  const index = batch.geometry.index!.array
  const count = meshes[0]!.geometry.index!.count
  expect(index.subarray(0, count).every((vertex) => vertex === 0)).toBe(true)
  expect(index.subarray(count, batch.geometry.drawRange.count).every((vertex) => vertex > 0)).toBe(
    true,
  )
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  restore()
  expect(meshes[0]!.visible).toBe(true)
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test('repeated edits of a static node reclaim dead geometry slots without overflow rebuilds', () => {
  registerBatchable({ block: blockDefinition.capabilities.batchable! })
  const { root, meshes } = setup('block', 4)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`block_${i}`)),
    1,
  )
  for (let i = 0; i < 60; i++) {
    store.release('block_0')
    meshes[0]!.geometry.dispose()
    meshes[0]!.geometry = new BoxGeometry(1 + i * 0.01, 1, 1)
    store.join([candidate('block_0')], 1)
  }
  expect(store.stats()).toMatchObject({ overflowRebuilds: 0, instances: 4 })
  // An unchanged shape rejoins into its old slot without copying geometry bytes.
  const copied = store.stats().geometryBytesCopied
  store.release('block_0')
  store.flushReleases()
  meshes[0]!.geometry = new BoxGeometry(1.59, 1, 1)
  store.join([candidate('block_0')], 1)
  expect(store.stats().geometryBytesCopied).toBe(copied)
})

function counting(run: () => void) {
  viewerExports.resetGpuWorkCounters()
  viewerExports.installGpuWorkCounters({ createRenderPipeline: () => ({}) })
  try {
    run()
  } finally {
    viewerExports.resetGpuWorkCounters()
  }
}
const counted = (before: ReturnType<typeof viewerExports.readGpuWorkCounters>) =>
  viewerExports.diffGpuWorkCounters(before, viewerExports.readGpuWorkCounters())

test('a same-shape rebuild under its node group never releases or re-merges', () =>
  counting(() => {
    const { root, meshes, material } = setup('slab', 8)
    const group = new Group().add(new Mesh(new BoxGeometry(), material))
    root.remove(meshes[0]!)
    root.add(group)
    sceneRegistry.nodes.set('slab_0', group)
    settle()
    const batch = batches(root)[0]!
    const before = viewerExports.readGpuWorkCounters()
    const identical = new Mesh(new BoxGeometry(), material)
    group.clear().add(identical)
    useScene.getState().dirtyNodes.add('slab_0' as never)
    captureChangedNodes()
    useScene.getState().dirtyNodes.clear()
    settle()
    expect(counted(before)).toMatchObject({ batchReleases: 0, batchMerges: 0, batchRebuilds: 0 })
    expect(batches(root)[0]).toBe(batch)
    // The replacement is draw-hidden so it never double-draws over the batch.
    expect(identical.layers.isEnabled(SCENE_LAYER)).toBe(false)
  }))

test('a one-wall edit releases and merges only the openings it moved and the slab it reshaped', () => {
  counting(() => {
    const levelId = 'level_house' as AnyNodeId
    const levelRoot = new Group()
    sceneRegistry.nodes.set(levelId, levelRoot)
    sceneRegistry.byType.level!.add(levelId)
    const material = new MeshBasicMaterial()
    const nodes: Record<string, AnyNode> = {}
    const meshes = new Map<string, Mesh>()
    const add = (id: string, type: string, parent: Group, node: Partial<AnyNode> = {}) => {
      const mesh = new Mesh(new BoxGeometry(), material)
      mesh.userData.itemModelSettled = true
      parent.add(mesh)
      sceneRegistry.nodes.set(id as AnyNodeId, mesh)
      sceneRegistry.byType[type]!.add(id)
      meshes.set(id, mesh)
      nodes[id] = { id, type, visible: true, children: [], ...node } as unknown as AnyNode
      return mesh
    }
    // Walls 0-3 bound room A and wall 4 a distant room; each hosts a door and a window.
    const xz = [0, 0, 4, 0, 4, 4, 0, 4, 20, 0, 24, 0]
    const corner = (i: number): [number, number] => [xz[2 * i]!, xz[2 * i + 1]!]
    const ends = [1, 2, 3, 0, 5]
    const wallGroups = ends.map((end, w) => {
      const id = `wall_${w}`
      const group = new Group()
      group.position.set(corner(w)[0], 0, corner(w)[1])
      levelRoot.add(group)
      sceneRegistry.nodes.set(id as AnyNodeId, group)
      sceneRegistry.byType.wall!.add(id)
      const children = ['door', 'window'].map((kind, k) => {
        add(
          `${kind}_${w}`,
          kind,
          group,
          (kind === 'door' ? DoorNode : WindowNode).parse({
            id: `${kind}_${w}`,
            parentId: id,
            position: [1 + k, 1, 0],
          }),
        ).position.x = 1 + k
        return `${kind}_${w}`
      })
      const start = corner(w)
      nodes[id] = WallNode.parse({ id, parentId: levelId, start, end: corner(end), children })
      return group
    })
    const slabs = [0, 10].map((x, i) => {
      const polygon = [0, 1, 1, 0].map((u, k) => [x + u * 4, k > 1 ? 4 : 0])
      const slab = SlabNode.parse({
        id: `slab_house_${i}`,
        parentId: levelId,
        elevation: 0.05,
        thickness: 0.05,
        polygon,
        holes: [],
      })
      return add(`slab_house_${i}`, 'slab', levelRoot, slab as never)
    })
    const polygon = [0, 1, 1, 0].map((u, k) => [0.06 + u * 3.88, k > 1 ? 3.94 : 0.06])
    const room = { name: 'Room A', parentId: levelId, spaceRole: 'room', polygon } as const
    const zone = ZoneNode.parse({ id: 'zone_room_a', ...room })
    nodes[zone.id] = zone
    const children = [...ends.map((_, w) => `wall_${w}`), 'slab_house_0', 'slab_house_1', zone.id]
    nodes[levelId] = LevelNode.parse({ id: levelId, children })
    useScene.setState({ nodes, rootNodeIds: [levelId], dirtyNodes: new Set() } as never)
    spatialGridManager.clear()
    const stopSpatialSync = initSpatialGridSync()
    useScene.setState({ dirtyNodes: new Set() })
    settle()
    expect([...meshes.values()].every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)

    const original = useScene.getState().nodes
    const moved = { ...original.wall_0!, start: [0, 0.5], end: [4, 0.5] }
    const reshaped = { ...zone, polygon: zone.polygon.map(([x, y]) => [x, y < 1 ? 0.56 : y]) }
    for (const [wall, room, z, depth] of [
      [moved, reshaped, 0.5, 3.5],
      [original.wall_0!, zone, 0, 4],
    ] as const) {
      const before = viewerExports.readGpuWorkCounters()
      useScene.setState({
        nodes: { ...useScene.getState().nodes, wall_0: wall, [zone.id]: room } as never,
      })
      useScene.getState().markDirty('wall_0' as AnyNodeId)
      useScene.getState().markDirty('slab_house_0' as AnyNodeId)
      // The room-zone update dirties room A's bounding walls, never distant ones.
      expect(useScene.getState().dirtyNodes.has('wall_4' as AnyNodeId)).toBe(false)
      captureChangedNodes()
      wallGroups[0]!.position.set(0, 0, z)
      slabs[0]!.geometry = new BoxGeometry(4, 0.1, depth)
      useScene.getState().dirtyNodes.clear()
      frame()
      const released = [...meshes].filter(([, mesh]) => mesh.layers.isEnabled(SCENE_LAYER))
      expect(released.map(([id]) => id).sort()).toEqual(['door_0', 'slab_house_0', 'window_0'])
      now += 181
      frame()
      expect(counted(before)).toMatchObject({ batchReleases: 3, batchMerges: 3, batchRebuilds: 0 })
    }
    stopSpatialSync()
  })
  spatialGridManager.clear()
})

test('streaming arrivals coalesce until quiet, then load has no stale batch or wake', () => {
  const { root, meshes } = setup('item', 8)
  const join = spyOn(NodeBatchStore.prototype, 'join')
  try {
    frame()
    for (let wave = 0; wave < 20; wave++) {
      now += 40
      meshes[0]!.geometry = new BoxGeometry(1 + wave / 10, 1, 1)
      releaseFromBatch('item_0')
      frame()
      now += 16
      frame()
    }
    expect(join).not.toHaveBeenCalled()
    now += 181
    frame()
    expect(join).toHaveBeenCalledTimes(1)
    expect(batches(root)).toHaveLength(1)
    expect(batches(root)[0]!.userData.shadowBoundsSource).toBe(false)
    expect(wakeRef.current).toBeNull()
    for (let i = 0; i < 180; i++) {
      now += 16
      frame()
    }
    expect(join).toHaveBeenCalledTimes(1)
    expect(wakeRef.current).toBeNull()
  } finally {
    join.mockRestore()
  }
})

test('initial batches wait through structural and tier waves, including 69 silent late models', async () => {
  const { meshes } = setup('item', 1115)
  const late = meshes.slice(1046)
  for (const mesh of late) mesh.userData.itemModelSettled = false
  const dirtyNodes = new Set<AnyNodeId>(['rock_pending' as AnyNodeId])
  useScene.setState({ hydrationToken: {}, dirtyNodes })
  const { engine, tick: run } = await batchOwner(() => now)
  const walls = spyOn(viewerExports, 'getPendingWallCount').mockReturnValue(1)
  const tick = (items: number, pending: boolean, tiers = 0) => {
    run(engine.camera, false, tiers)
    expect(getNodeBatchStats().nodes).toBe(items)
    expect(scenePendingWork.sources().includes('initial-node-batches')).toBe(pending)
  }
  try {
    tick(0, true)
    now += 15_001
    tick(0, false)
    expect(wakeRef.current).toBeNull()
    dirtyNodes.clear()
    tick(0, true)
    now += 12_000
    walls.mockReturnValue(0)
    tick(0, true, 1)
    tick(1046, true)
    now += 1200
    for (const mesh of late) mesh.userData.itemModelSettled = true
    tick(1115, false)
    expect(wakeRef.current).toBeNull()
    expect(meshes.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  } finally {
    walls.mockRestore()
    await engine.dispose()
  }
})

test('hydration ends with the wave that joins the last mates, and a late mate still finds its peer', async () => {
  const { meshes } = setup('item', 6)
  for (const mesh of meshes.slice(3)) mesh.material = new MeshBasicMaterial()
  const late = meshes[5]!
  late.material = meshes[4]!.material
  late.userData.itemModelSettled = false
  useScene.setState({ hydrationToken: {} } as never)
  const { engine, tick } = await batchOwner(() => now)
  const join = spyOn(NodeBatchStore.prototype, 'join')
  const pending = () => scenePendingWork.sources().includes('initial-node-batches')
  try {
    tick()
    expect(getNodeBatchStats().nodes).toBe(3)
    // Its model still loads: the scene is not whole yet.
    expect(pending()).toBe(true)
    late.userData.itemModelSettled = true
    for (let i = 0; i < 4 && pending(); i++) {
      now += 1200
      tick()
    }
    expect(pending()).toBe(false)
    expect(getNodeBatchStats().nodes).toBe(5)
    // The late item alone, then with its peer. Nothing is offered a second time in vain.
    expect(join.mock.calls.map(([wave]) => wave.length)).toEqual([5, 1, 3])
    expect(wakeRef.current).toBeNull()
  } finally {
    join.mockRestore()
    await engine.dispose()
  }
})

test.each([
  ['a node', 'item_0'],
  ['the host of a node', 'item_1'],
])('hydration does not wait for the model of %s that the compiler took over', async (_, taken) => {
  const { meshes } = setup('item', 5)
  const nodes = useScene.getState().nodes as Record<string, AnyNode>
  const hosted = { ...nodes, item_0: { ...nodes.item_0, parentId: 'item_1' } }
  const late = meshes[4]!
  late.userData.itemModelSettled = false
  const dirtyNodes = new Set<AnyNodeId>()
  useScene.setState({ nodes: hosted, hydrationToken: {}, dirtyNodes } as never)
  const { engine, tick } = await batchOwner(() => now)
  const pending = () => scenePendingWork.sources().includes('initial-node-batches')
  try {
    tick()
    expect(pending()).toBe(true)
    const takeOver = (id: string) => {
      const standIn = new Group()
      standIn.userData = { nodeId: id, compilerStandIn: true }
      sceneRegistry.nodes.set(id, standIn)
    }
    takeOver(taken)
    tick()
    // Its mark comes, and goes, once it has left the registry diff.
    dirtyNodes.add('item_0' as AnyNodeId)
    captureChangedNodes()
    dirtyNodes.clear()
    tick()
    late.userData.itemModelSettled = true
    for (let i = 0; i < 4 && pending(); i++) {
      now += 1200
      tick()
    }
    expect(pending()).toBe(false)
  } finally {
    await engine.dispose()
  }
})

test.each([
  ['a facade in view, until its own model is on screen', 40, 0, true],
  ['a cup', 0.1, 0, false],
  ['a facade behind the camera', 40, 80, false],
])('a lighter mesh holds hydration for %s', async (_, size, z, holds) => {
  setup('item', 5)
  useScene.setState({ hydrationToken: {} } as never)
  const { engine, tick } = await batchOwner(() => now)
  const camera = new PerspectiveCamera(50, 4 / 3, 0.1, 500)
  camera.position.z = 50
  camera.updateMatrixWorld()
  const { models } = getViewerVisualBudget(engine.renderer)
  models.camera = camera
  const node = ItemNode.parse({
    id: 'item_0',
    position: [0, 0, z],
    asset: {
      id: 'a',
      category: 'x',
      name: 'a',
      thumbnail: '',
      src: '/a.glb',
      dimensions: [size, size, 1],
    },
  })
  const end = models.requestItem(node, undefined, () => {})
  const pending = () => scenePendingWork.sources().includes('initial-node-batches')
  const run = (frames: number) => {
    for (let i = 0; i < frames; i++) {
      now += 200
      tick(camera)
    }
  }
  try {
    run(10)
    // Everything drawn so far is joined meanwhile.
    expect(getNodeBatchStats().nodes).toBe(5)
    expect(pending()).toBe(holds)
    if (!holds) return
    end(() => {})
    tick(camera)
    expect(pending()).toBe(true)
    run(4)
    expect(pending()).toBe(false)
  } finally {
    await engine.dispose()
  }
})

test('a model that never arrives cannot hold hydration for longer than the stall', async () => {
  setup('item', 5)
  useScene.setState({ hydrationToken: {} } as never)
  const { engine, tick } = await batchOwner(() => now)
  const { models } = getViewerVisualBudget(engine.renderer)
  models.camera = engine.camera
  spyOn(models, 'unshownInView').mockReturnValue(['item_0'])
  const pending = () => scenePendingWork.sources().includes('initial-node-batches')
  try {
    for (let i = 0; i < 10; i++) {
      now += 200
      tick()
    }
    expect(pending()).toBe(true)
    now += 15_001
    tick()
    expect(pending()).toBe(false)
  } finally {
    await engine.dispose()
  }
})

test('a late registry mount and replacement of a placeholder re-offer missed sources', () => {
  const { root, meshes } = setup('item', 5)
  const empty = new Group()
  empty.userData.itemModelSettled = true
  root.remove(meshes[4]!).add(empty)
  sceneRegistry.nodes.set('item_4', empty)
  sceneRegistry.nodes.delete('item_0')
  meshes[1]!.geometry.userData.placeholder = true
  settle()
  expect(getNodeBatchStats().nodes).toBe(2)
  meshes[1]!.geometry.userData.placeholder = false
  useViewer.getState().bumpGeometryRevision()
  frame()
  expect(getNodeBatchStats().nodes).toBe(3)
  // A mount is a new member of the scene: it waits for the quiet window as any added node does.
  sceneRegistry.nodes.set('item_0', meshes[0]!)
  frame()
  expect(getNodeBatchStats().nodes).toBe(3)
  now += 181
  frame()
  expect(getNodeBatchStats().nodes).toBe(4)
  empty.add(meshes[4]!)
  frame()
  expect(getNodeBatchStats().nodes).toBe(5)
})

test('hydration accumulates ready sources across slow wall waves and publishes once on drain', () => {
  const { root, meshes } = setup('item', 24)
  const dirtyNodes = new Set(meshes.map((_, i) => `item_${i}` as AnyNodeId))
  useScene.setState({ hydrationToken: {}, dirtyNodes })
  let pending = 1
  const queue = spyOn(viewerExports, 'getPendingWallCount').mockImplementation(() => pending)
  const join = spyOn(NodeBatchStore.prototype, 'join')
  try {
    for (let wave = 0; wave < 6; wave++) {
      for (let i = wave * 4; i < (wave + 1) * 4; i++) dirtyNodes.delete(`item_${i}` as AnyNodeId)
      now += 1500
      settle()
      expect(join).not.toHaveBeenCalled()
      expect(meshes.every((mesh) => mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
    }
    pending = 0
    frame()
    expect(join).toHaveBeenCalledTimes(1)
    expect(batches(root)[0]!.instanceCount).toBe(24)
    expect(meshes.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
    expect(wakeRef.current).toBeNull()
  } finally {
    join.mockRestore()
    queue.mockRestore()
  }
})

test('a committed move retains its fast window while a wall producer has not delivered geometry', () => {
  const { meshes } = setup('item', 8)
  settle()
  now += 10_000
  notifyUserEditCommitted()
  now += 181
  let pending = 1
  const queue = spyOn(viewerExports, 'getPendingWallCount').mockImplementation(() => pending)
  try {
    notifyUserEditCommitted()
    frame()
    now += 16
    releaseFromBatch('item_0')
    meshes[0]!.position.x++
    pending = 0
    frame()
    now += 32
    frame()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  } finally {
    queue.mockRestore()
  }
})

test('a discrete commit rejoins after two quiet frames; repeated commits keep coalescing', () => {
  const { meshes } = setup('item', 8)
  settle()
  now += 10_000
  const change = () => {
    releaseFromBatch('item_0')
    meshes[0]!.position.x++
    frame()
  }
  notifyUserEditCommitted()
  now += 181
  change()
  notifyUserEditCommitted()
  now += 16
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  now += 16
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  for (let i = 0; i < 5; i++) {
    now += 40
    change()
    notifyUserEditCommitted()
    now += 32
    frame()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  }
  now += 181
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test.each(['selectedIds', 'previewSelectedIds', 'externalSelectedIds', 'hoveredId'] as const)(
  '%s waits for its event and consumes the leftover settle timer',
  (field) => {
    const { meshes } = setup('item')
    unsubscribe()
    let wakes = 0
    unsubscribe = subscribeBatchInteractions(() => wakes++)
    const setTint = (active: boolean) => {
      if (field === 'selectedIds') {
        useViewer.setState({
          selection: { ...useViewer.getState().selection, selectedIds: active ? ['item_0'] : [] },
        } as never)
      } else if (field === 'hoveredId') {
        useViewer.setState({ hoveredId: active ? 'item_0' : null } as never)
      } else {
        useViewer.setState({ [field]: active ? ['item_0'] : [] } as never)
      }
    }
    setTint(true)
    expect(wakes).toBe(1)
    frame()
    expect(wakeRef.current).not.toBeNull()
    now += 181
    frame()
    expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    // The frame consumed its pending timer itself, even though a tinted node remains stale.
    expect(wakeRef.current).toBeNull()
    now += 10_000
    frame()
    expect(wakeRef.current).toBeNull()
    setTint(false)
    expect(wakes).toBe(2)
    frame()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  },
)

test.each(['overrides', 'transforms'] as const)(
  'a stationary live %s edit rests, rejoins on clear, and unsubscribes on unmount',
  (kind) => {
    const { meshes } = setup('item')
    settle()
    unsubscribe()
    let wakes = 0
    unsubscribe = subscribeBatchInteractions(() => wakes++)
    const live = kind === 'overrides' ? useLiveNodeOverrides : useLiveTransforms
    live.getState().set('item_0', { position: [1, 0, 0], rotation: 0 })
    expect(wakes).toBeGreaterThan(0)
    settle()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(wakeRef.current).toBeNull()
    now += 10_000
    frame()
    expect(wakeRef.current).toBeNull()
    wakes = 0
    live.getState().clear('item_0')
    expect(wakes).toBeGreaterThan(0)
    // Clearing overrides marks the restored geometry dirty; its system consumes that mark.
    captureChangedNodes()
    useScene.getState().clearDirty('item_0' as AnyNodeId)
    settle()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
    unsubscribe()
    wakes = 0
    live.getState().set('item_0', { position: [2, 0, 0], rotation: 0 })
    live.getState().clear('item_0')
    expect(wakes).toBe(0)
  },
)

test('a stuck dirty mark cannot renew the settle window or poll forever', () => {
  const { meshes } = setup('item')
  useScene.getState().dirtyNodes.add('item_0' as AnyNodeId)
  captureChangedNodes()
  frame()
  for (let i = 0; i < 30; i++) {
    now += 200
    captureChangedNodes()
    frame()
    expect(wakeRef.current).toBeNull()
  }
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  useScene.getState().clearDirty('item_0' as AnyNodeId)
  viewerExports.notifyNodeGeometryRebuilt('item_0')
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test('deselecting an instanced node batches its original material before highlight disposal', () => {
  const { root, meshes, material } = setup('item', 1)
  const instances = new InstancedMesh(new BoxGeometry(), material, 3)
  for (let i = 0; i < 3; i++) instances.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0))
  instances.userData.itemModelSettled = true
  root.remove(meshes[0]!)
  root.add(instances)
  sceneRegistry.nodes.set('item_0', instances)
  useViewer.setState({
    selection: { ...useViewer.getState().selection, selectedIds: ['item_0'] },
  } as never)
  const highlighted = viewerExports.markHighlight(material.clone(), material)
  highlighted.color.set('#4488ff')
  instances.material = highlighted
  settle()
  expect(batches(root)).toHaveLength(0)
  useViewer.setState({
    selection: { ...useViewer.getState().selection, selectedIds: [] },
  } as never)
  // rAF runs before SelectionManager's passive material restoration effect.
  frame()
  expect(instances.material).toBe(highlighted)
  expect(batches(root)).toHaveLength(1)
  expect(batches(root)[0]!.material).toBe(material)
  expect(batches(root)[0]!.instanceCount).toBe(3)
  instances.material = material
  highlighted.dispose()
  frame()
  expect(batches(root)[0]!.material).toBe(material)
  expect(instances.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(wakeRef.current).toBeNull()
})

test('a stuck descendant dirty mark cannot repeatedly release its composite parent', () => {
  registerBatchable({ stair: staticBatchable })
  const { meshes } = setup('stair')
  const nodes = useScene.getState().nodes
  useScene.setState({
    nodes: {
      ...nodes,
      stair_0: { ...nodes.stair_0, children: ['sseg_test'] },
      sseg_test: StairSegmentNode.parse({ id: 'sseg_test', parentId: 'stair_0' }),
    },
  } as never)
  useScene.getState().clearDirty('stair_0' as AnyNodeId)
  useScene.getState().clearDirty('sseg_test' as AnyNodeId)
  settle()
  useScene.getState().dirtyNodes.add('sseg_test' as AnyNodeId)
  captureChangedNodes()
  frame()
  for (let i = 0; i < 30; i++) {
    now += 200
    captureChangedNodes()
    frame()
    expect(wakeRef.current).toBeNull()
  }
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  useScene.getState().clearDirty('sseg_test' as AnyNodeId)
  viewerExports.notifyNodeGeometryRebuilt('stair_0')
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test('empty batches retained during a stationary wall override wait for its event', () => {
  const { root, meshes } = setup('slab', 3)
  useScene.setState({
    nodes: {
      ...useScene.getState().nodes,
      wall_drag: {
        id: 'wall_drag',
        type: 'wall',
        containedIn: 'level_test',
        shapeSource: { kind: 'native', recipeId: 'wall' },
        start: [0, 0],
        end: [8, 0],
        links: [],
        params: {},
        parentId: 'level_test',
        children: [],
      },
    },
  } as never)
  settle()
  const batch = batches(root)[0]
  useLiveNodeOverrides.getState().set('wall_drag', { thickness: 0.2 })
  for (let i = 0; i < meshes.length; i++) releaseFromBatch(`slab_${i}`)
  settle()
  expect(batches(root)[0]).toBe(batch)
  expect(batch!.instanceCount).toBe(0)
  expect(wakeRef.current).toBeNull()
  now += 10_000
  frame()
  expect(wakeRef.current).toBeNull()
  expect(batches(root)[0]).toBe(batch)
  useLiveNodeOverrides.getState().clear('wall_drag')
  useScene.getState().dirtyNodes.clear()
  settle()
  expect(batches(root)[0]).toBe(batch)
  expect(meshes.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
})

test('a settled frame cancels the outstanding wake instead of just forgetting its handle', async () => {
  setup('item')
  useViewer.setState({
    selection: { ...useViewer.getState().selection, selectedIds: ['item_0'] },
  } as never)
  let wakes = 0
  const invalidate = () => wakes++
  runBatchFrame(invalidate, wakeRef)
  expect(wakeRef.current).not.toBeNull()
  now += 181
  runBatchFrame(invalidate, wakeRef)
  expect(wakeRef.current).toBeNull()
  await Bun.sleep(220)
  expect(wakes).toBe(0)
})

/** Which sources the packed draw shows, read from the vertices its live triangles use. */
function shownSources(batch: Mesh, verticesPerSource: number): number[] {
  const { drawRange, index } = batch.geometry
  const shown = new Set<number>()
  for (let i = drawRange.start; i < drawRange.start + drawRange.count; i++) {
    const vertex = index!.getX(i)
    if (vertex) shown.add(Math.floor((vertex - 1) / verticesPerSource))
  }
  return [...shown].sort((a, b) => a - b)
}

test('exact layers keep a shared batch, filter per source and restore without rebuilding', () => {
  const { root, meshes } = setup()
  const visible = (batch: Mesh) => shownSources(batch, 24)
  try {
    viewerExports.applyIsolation(['ceiling_0', 'ceiling_2'], true)
    settle()
    viewerExports.refreshIsolation(root)()
    expect(batches(root)).toHaveLength(1)
    const batch = batches(root)[0]!
    expect(batch.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(visible(batch)).toEqual([0, 2])
    expect(meshes[1]!.layers.isEnabled(viewerExports.BATCHED_LAYER)).toBe(false)
    expect(meshes[0]!.layers.isEnabled(viewerExports.BATCHED_LAYER)).toBe(true)
    const restore = viewerExports.temporarilyShowPresentation(root)
    expect(visible(batch)).toEqual([0, 1, 2, 3])
    restore()
    expect(visible(batch)).toEqual([0, 2])
    viewerExports.applyIsolation(['ceiling_1'], true)
    frame()
    expect(visible(batch)).toEqual([1])
    viewerExports.clearIsolation()
    expect(visible(batch)).toEqual([0, 1, 2, 3])
    expect(batches(root)[0]).toBe(batch)
    viewerExports.applyIsolation(['ceiling_0'], true, ['ceiling_1'])
    frame()
    expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(meshes[1]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(batches(root)).toHaveLength(0)
  } finally {
    viewerExports.clearIsolation()
  }
})

test('growth, X-ray and delayed releases preserve the isolated source mask', () => {
  const { root, meshes } = setup('ceiling', 12)
  // Dense enough for the later wave to outgrow the first allocation.
  for (const mesh of meshes) mesh.geometry = new BoxGeometry(1, 1, 1, 13, 13, 13)
  const vertices = meshes[0]!.geometry.getAttribute('position').count
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  const initial = meshes.map((_, i) => candidate(`ceiling_${i}`))
  try {
    store.join(initial.slice(0, 2), 1)
    viewerExports.applyIsolation(['ceiling_0', 'ceiling_9'], true)
    store.setVisibility((id) => id !== 'ceiling_0')
    store.join(initial.slice(2), 1)
    const batch = batches(root)[0]!
    expect(store.stats().overflowRebuilds).toBe(1)
    const shown = () => shownSources(batch, vertices)
    expect(shown()).toEqual([9])
    store.setVisibility(null)
    expect(shown()).toEqual([0, 9])
    store.release('ceiling_9')
    viewerExports.applyIsolation(['ceiling_1', 'ceiling_9'], true)
    expect(shown()).toEqual([1])
    viewerExports.clearIsolation()
    expect(shown()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11])
    store.flushReleases()
  } finally {
    viewerExports.clearIsolation()
  }
})

function cullGallery(kind: 'batch' | 'xray') {
  const zone = ZoneNode.parse({
    id: `zone_${kind}_cull`,
    parentId: 'level_test',
    name: kind === 'xray' ? 'Gallery' : 'Long Gallery',
    enclosureStatus: 'enclosed',
    polygon: [
      [50, -10],
      [85, -10],
      [85, 10],
      [50, 10],
    ],
  })
  const roof = RoofNode.parse({
    id: `roof_${kind}_cull`,
    parentId: 'level_test',
    visible: true,
  })
  const xs = [51, 60, 70, 80]
  const nodes: Record<string, AnyNode> = {
    ...useScene.getState().nodes,
    level_test: {
      ...useScene.getState().nodes.level_test,
      children: [...(useScene.getState().nodes.level_test as LevelNode).children, zone.id, roof.id],
    } as AnyNode,
    [zone.id]: zone as AnyNode,
    [roof.id]: roof as AnyNode,
  }
  for (let i = 0; i < 4; i++) {
    const id = `item_${i}`
    const obj = sceneRegistry.nodes.get(id)!
    obj.position.set(xs[i]!, 0, 0)
    obj.updateMatrixWorld(true)
    nodes[id] = {
      ...nodes[id],
      position: [xs[i]!, 0, 0],
      asset: {
        id: `${kind === 'xray' ? 'ax' : 'a'}_${i}`,
        name: id,
        category: 'seating',
        thumbnail: '',
        src: '/chair.glb',
        dimensions: [1, 1, 1],
      },
      scale: [1, 1, 1],
    } as AnyNode
  }
  useScene.setState({ nodes: nodes as Record<AnyNodeId, AnyNode> })
  return nodes
}

test.each(['merged', 'instanced'] as const)(
  'distance-culled %s items toggle slice visibility synchronously in O(changed) without releasing or rebuilding the batch',
  (kind) => {
    const { root, meshes } = setup('item', 4)
    if (kind === 'instanced') {
      const shape = new BoxGeometry(1, 1, 1, 12, 12, 12)
      for (const mesh of meshes) mesh.geometry = shape
    }
    const nodes = cullGallery('batch')

    // Form batch up close
    settle()
    const batchBefore = batches(root)[0]!
    expect(batchBefore).toBeDefined()
    expect(batchBefore.userData.visibleSlices).toBe(4)
    expect(batchBefore instanceof InstancedMesh).toBe(kind === 'instanced')
    const version = batchBefore.userData.batchVersion
    const before = getNodeBatchStats()

    const controller = viewerExports.createInteriorCullController()
    try {
      // Camera at origin: hullDist = 50 m (>= 48 m), item_0 at x=51 (dist ~50.13 <= 54) stays visible,
      // while item_1..3 (x >= 60, dist > 54 m) distance-cull synchronously via delta listener.
      controller.update(new Vector3(0, 0, 0), nodes as Record<AnyNodeId, AnyNode>)
      expect(viewerExports.isDistanceCulledNode('item_0')).toBe(false)
      expect(viewerExports.isDistanceCulledNode('item_1')).toBe(true)
      expect(meshes[1]!.layers.isEnabled(viewerExports.BATCHED_LAYER)).toBe(false)
      expect(batches(root)[0]).toBe(batchBefore)
      expect(batchBefore.userData.visibleSlices).toBe(1)
      expect(batchBefore.instanceCount).toBe(4)
      expect(batchBefore.userData.batchVersion).toBe(version)
      if (batchBefore instanceof InstancedMesh) expect(batchBefore.count).toBe(1)
      // An unchanged dirty mark while the eye mask is active must not release a source.
      useScene.getState().dirtyNodes.add('item_1' as AnyNodeId)
      captureChangedNodes()
      useScene.getState().dirtyNodes.clear()
      frame()
      expect(getNodeBatchStats()).toEqual(before)

      // withDistanceCullSuspended reveals all 4 batch slices synchronously for probe renders, then restores
      viewerExports.withDistanceCullSuspended(() => {
        expect(batchBefore.userData.visibleSlices).toBe(4)
        expect(batchBefore.userData.batchVersion).toBe(version)
        expect(meshes[1]!.layers.isEnabled(viewerExports.BATCHED_LAYER)).toBe(true)
      })
      expect(batchBefore.userData.visibleSlices).toBe(1)
      expect(meshes[1]!.layers.isEnabled(viewerExports.BATCHED_LAYER)).toBe(false)

      // Restore all synchronously (export / camera near): all 4 slices & BATCHED_LAYER restore without advancing a frame
      controller.restoreAll()
      expect(batches(root)[0]).toBe(batchBefore)
      expect(batchBefore.userData.visibleSlices).toBe(4)
      expect(meshes[1]!.layers.isEnabled(viewerExports.BATCHED_LAYER)).toBe(true)
      expect(batchBefore.userData.batchVersion).toBe(version)
      expect(getNodeBatchStats()).toEqual(before)
      if (batchBefore instanceof InstancedMesh) expect(batchBefore.count).toBe(4)

      // A cold join can also land after the controller has hidden these sources.
      resetNodeBatchState()
      controller.update(new Vector3(0, 0, 0), nodes as Record<AnyNodeId, AnyNode>)
      settle()
      const cold = batches(root)[0]!
      expect(cold.instanceCount).toBe(4)
      expect(cold.userData.visibleSlices).toBe(1)
      const coldVersion = cold.userData.batchVersion
      controller.restoreAll()
      expect(cold.userData.visibleSlices).toBe(4)
      expect(cold.userData.batchVersion).toBe(coldVersion)
      expect(meshes.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
    } finally {
      controller.restoreAll()
    }
  },
)

test('NodeBatchSystem restores all 32 batched items synchronously on acquireLod0Lock for zero-frame GLB export and re-batches on unlock', async () => {
  const { root, meshes } = setup('item', 32)
  const renderer = await create(createElement(NodeBatchSystem))
  let releaseLock: (() => void) | null = null
  try {
    await renderer.advanceFrames(1, 1 / 60)
    now += 200
    await renderer.advanceFrames(1, 1 / 60)

    expect(getNodeBatchStats().instances).toBe(32)
    expect(batches(root)).toHaveLength(1)
    expect(meshes.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)

    // acquireLod0Lock() runs synchronously with ZERO frames advanced (mirrors prepareSceneForExportAsync)
    releaseLock = await viewerExports.acquireLod0Lock()
    expect(meshes.every((mesh) => mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
    expect(getNodeBatchStats().instances).toBe(0)
    expect(getNodeBatchStats().batches).toBe(0)
    expect(batches(root)).toHaveLength(0)

    // Simulate prepareSceneForExportAsync clone: strip pascalExport:'strip' and prune !SCENE_LAYER
    const exportedMeshes: Mesh[] = []
    for (const child of root.children) {
      if (child.userData?.pascalExport === 'strip') continue
      if ((child as Mesh).isMesh && child.layers.isEnabled(SCENE_LAYER)) {
        exportedMeshes.push(child as Mesh)
      }
    }
    expect(exportedMeshes).toHaveLength(32)

    // Even if a frame ticks while locked, items stay unbatched
    await renderer.advanceFrames(1, 1 / 60)
    expect(getNodeBatchStats().instances).toBe(0)

    releaseLock()
    releaseLock = null
    now += 200
    await renderer.advanceFrames(1, 1 / 60)
    expect(getNodeBatchStats().instances).toBe(32)
    expect(batches(root)).toHaveLength(1)
    expect(meshes.every((mesh) => !mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  } finally {
    releaseLock?.()
    await renderer.unmount()
  }
})

test('setNodeVisibility avoids Box3.union scans when hiding slices and keeps conservative/empty bounds accurately', () => {
  const { root, meshes } = setup('item', 32)
  for (let i = 0; i < 32; i++) {
    meshes[i]!.position.set(i * 2, 0, 0)
    meshes[i]!.updateMatrixWorld(true)
  }
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`item_${i}`)),
    1,
  )
  const batch = batches(root)[0]!
  expect(batch.userData.visibleSlices).toBe(32)

  const unionSpy = spyOn(Box3.prototype, 'union')
  try {
    // Hiding 1 of 32 slices invokes Box3.prototype.union 0 times while leaving 31 slices visible
    store.setNodeVisibility(['item_0'], (id) => id !== 'item_0')
    expect(unionSpy).toHaveBeenCalledTimes(0)
    expect(batch.userData.visibleSlices).toBe(31)
    expect(batch.visible).toBe(true)
    expect(batch.geometry.boundingBox!.isEmpty()).toBe(false)

    // Showing 1 slice back unions ONLY that single slice's bounds (1 union call, not 32)
    store.setNodeVisibility(['item_0'], () => true)
    expect(unionSpy).toHaveBeenCalledTimes(1)
    expect(batch.userData.visibleSlices).toBe(32)

    // Hiding all 32 slices empties boundingBox and zeroes boundingSphere.radius with 0 union calls
    unionSpy.mockClear()
    const allIds = meshes.map((_, i) => `item_${i}`)
    store.setNodeVisibility(allIds, () => false)
    expect(unionSpy).toHaveBeenCalledTimes(0)
    expect(batch.userData.visibleSlices).toBe(0)
    expect(batch.visible).toBe(false)
    expect(batch.geometry.boundingBox!.isEmpty()).toBe(true)
    expect(batch.geometry.boundingSphere!.radius).toBe(0)
  } finally {
    unionSpy.mockRestore()
  }
})

test('setNodeVisibility preserveBatchVersion toggles visibility and indices without bumping batchVersion', () => {
  const { root, meshes } = setup('item', 4)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`item_${i}`)),
    1,
  )
  const batch = batches(root)[0]!
  const baselineVersion = batch.userData.batchVersion as number
  const index = batch.geometry.index!
  const nonZeroCount = () => {
    let count = 0
    for (let i = 0; i < index.count; i++) if (index.getX(i) !== 0) count++
    return count
  }
  const fullNonZero = nonZeroCount()
  expect(fullNonZero).toBeGreaterThan(0)

  // Transient toggle (e.g. probe capture suspend/resume): updates slice visibility + indices,
  // but keeps batchVersion untouched so Lights does not invalidate cached shadows.
  store.setNodeVisibility(['item_0'], (id) => id !== 'item_0', { preserveBatchVersion: true })
  expect(batch.userData.visibleSlices).toBe(3)
  expect(nonZeroCount()).toBeLessThan(fullNonZero)
  expect(batch.userData.batchVersion).toBe(baselineVersion)

  store.setNodeVisibility(['item_0'], () => true, { preserveBatchVersion: true })
  expect(batch.userData.visibleSlices).toBe(4)
  expect(nonZeroCount()).toBe(fullNonZero)
  expect(batch.userData.batchVersion).toBe(baselineVersion)

  // Default call (preserveBatchVersion omitted): still bumps batchVersion on real visibility edits.
  store.setNodeVisibility(['item_0'], (id) => id !== 'item_0')
  expect(batch.userData.visibleSlices).toBe(3)
  expect(batch.userData.batchVersion).toBe(baselineVersion + 1)
})

test('enabling x-ray and updating scene nodes on the same frame as a distance-cull delta applies x-ray visibility accurately', () => {
  const prevSnapshot = nodeRegistry._snapshot()
  nodeRegistry._register({
    kind: 'item',
    schemaVersion: 1,
    capabilities: { batchable: itemBatchable },
    extensions: { 'pascal:viewer': { family: 'items' } },
  } as never)
  nodeRegistry._register({
    kind: 'rug',
    schemaVersion: 1,
    capabilities: { batchable: itemBatchable },
    extensions: { 'pascal:viewer': { family: 'floors' } },
  } as never)

  const { root } = setup('item', 4)
  const nodes = cullGallery('xray')
  settle()

  const batch = batches(root)[0]!
  expect(batch.userData.visibleSlices).toBe(4)

  const controller = viewerExports.createInteriorCullController()
  try {
    // Distance-cull item_1..3 before enabling X-ray.
    controller.update(new Vector3(0, 0, 0), nodes as Record<AnyNodeId, AnyNode>)
    expect(viewerExports.isDistanceCulledNode('item_0')).toBe(false)
    expect(viewerExports.isDistanceCulledNode('item_1')).toBe(true)
    expect(batch.userData.visibleSlices).toBe(1)

    // Enable x-ray ('items'), then update nodes on the same frame (reclassifying item_0 to 'rug'/'floors')
    // BEFORE the x-ray bypass restores item_1..3 via a distance-cull delta.
    useViewer.setState({ xrayFamily: 'items' })
    const updatedNodes: Record<string, AnyNode> = {
      ...nodes,
      item_0: {
        ...nodes.item_0!,
        type: 'rug',
      } as AnyNode,
    }
    useScene.setState({ nodes: updatedNodes as Record<AnyNodeId, AnyNode> })

    // Distance-cull restore delta fires only for item_1..3, yet item_0 (outside x-ray family 'items') must hide too!
    controller.update(new Vector3(0, 0, 0), updatedNodes as Record<AnyNodeId, AnyNode>)
    expect(viewerExports.isDistanceCulledNode('item_0')).toBe(false)
    expect(viewerExports.isDistanceCulledNode('item_1')).toBe(false)
    expect(batch.userData.visibleSlices).toBe(3)

    // Subsequent frame maintains consistent x-ray visibility.
    frame()
    expect(batch.userData.visibleSlices).toBe(3)

    // Clearing x-ray restores item_0 and allows item_1..3 to re-cull on update, then restoreAll shows all 4.
    useViewer.setState({ xrayFamily: null })
    expect(batch.userData.visibleSlices).toBe(4)
    controller.update(new Vector3(0, 0, 0), updatedNodes as Record<AnyNodeId, AnyNode>)
    expect(viewerExports.isDistanceCulledNode('item_1')).toBe(true)
    expect(batch.userData.visibleSlices).toBe(1)
    controller.restoreAll()
    expect(batch.userData.visibleSlices).toBe(4)
  } finally {
    useViewer.setState({ xrayFamily: null })
    controller.restoreAll()
    prevSnapshot()
  }
})

function instanceBatch(root: Group) {
  const mesh = batches(root)[0]
  if (!(mesh instanceof InstancedMesh)) throw new Error('Missing instance batch')
  return mesh
}

test('static tiered items share a dense shape, preserve picks and compact only visible placements', () => {
  const { root, meshes, material } = setup('item', 4)
  material.visible = false
  const shape = new BoxGeometry(1, 1, 1, 12, 12, 12)
  const finish = new MeshStandardMaterial()
  const nodes = { ...useScene.getState().nodes }
  const leaves = meshes.map((host, i) => {
    const leaf = new Mesh(shape, finish)
    leaf.userData.pascalItemMaterialCapture = { captured: true, authoredMaterials: finish }
    host.position.x = i * 2
    host.add(leaf)
    const id = `item_${i}` as AnyNodeId
    nodes[id] = {
      ...nodes[id],
      source: { manifest: { lods: {}, lights: [], animations: [] } },
    } as never
    return leaf
  })
  useScene.setState({ nodes })
  const bytesBefore = getNodeBatchStats().geometryBytesCopied
  let disposed = 0
  shape.addEventListener('dispose', () => disposed++)
  settle()
  const batch = instanceBatch(root)
  expect(batch).toBeInstanceOf(InstancedMesh)
  expect(batch.geometry).toBe(shape)
  expect(batch.instanceMatrix.usage).toBe(StaticDrawUsage)
  expect(batch.count).toBe(4)
  expect(getNodeBatchStats().geometryBytesCopied).toBe(bytesBefore)
  expect(leaves.every((leaf) => !leaf.visible)).toBe(true)
  expect(collectBatchCandidate('item_1', { ignoreBatchedHold: true })?.entries[0]?.mesh).toBe(
    leaves[1],
  )
  root.updateMatrixWorld(true)
  const ray = new Raycaster(new Vector3(2, 0, 4), new Vector3(0, 0, -1))
  setSurfaceRaycastLayers(ray.layers)
  expect(ray.intersectObject(leaves[1]!)[0]?.object).toBe(leaves[1])
  useViewer.setState({ hoveredId: 'item_1' } as never)
  frame()
  expect(leaves[1]!.visible).toBe(true)
  expect(batch.count).toBe(3)
  expect(batch.userData.subIds).toEqual(['item_0', 'item_3', 'item_2'])
  expect(batch.userData.instanceOwners.map((o: { nodeId: string }) => o.nodeId)).toEqual([
    'item_0',
    'item_3',
    'item_2',
  ])
  useViewer.setState({ hoveredId: null })
  settle()
  expect(batch.count).toBe(4)
  resetNodeBatchState()
  expect(disposed).toBe(0)
  expect(leaves.every((leaf) => leaf.visible)).toBe(true)
})

test('delayed dense copies grow only the instance buffer and preserve hidden owners', () => {
  const { root, meshes } = setup('item', 34)
  const shape = new BoxGeometry(1, 1, 1, 12, 12, 12)
  for (const mesh of meshes) mesh.geometry = shape
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  const all = meshes.map((_, i) => candidate(`item_${i}`))
  for (const [i, source] of all.entries()) source.entries[0]!.subId = `part-${i}`
  store.join(all.slice(0, 32), 2)
  const first = instanceBatch(root)
  let disposed = 0
  first.addEventListener('dispose', () => disposed++)
  store.setVisibility((id) => id !== 'item_0')
  expect(first.count).toBe(31)
  store.join(all.slice(32), 2)
  const next = instanceBatch(root)
  expect(disposed).toBe(1)
  expect(next.geometry).toBe(shape)
  expect(next.count).toBe(33)
  expect(next.userData.instanceOwners).toHaveLength(33)
  expect(next.userData.subIds).toHaveLength(33)
  expect(next.userData.subIds).not.toContain('part-0')
  expect(next.userData.subIds).toContain('part-33')
  expect(next.userData.templateNodeIds).not.toContain('item_0')
  store.setVisibility(null)
  expect(next.count).toBe(34)
  expect(next.userData.templateNodeIds).toHaveLength(34)
  expect(store.stats().geometryBytesCopied).toBe(0)
})

test('mirrored and sheared dense item placements keep the baked normal and winding path', () => {
  const { root, meshes } = setup('item', 4)
  const shape = new BoxGeometry(1, 1, 1, 12, 12, 12)
  for (const mesh of meshes) mesh.geometry = shape
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  const all = meshes.map((_, i) => candidate(`item_${i}`))
  for (const [i, c] of all.entries()) {
    const matrix = c.entries[0]!.matrixInLevel
    if (i < 2) matrix.makeScale(-1, 1, 1)
    else matrix.makeShear(0.1, 0, 0, 0, 0, 0)
  }
  expect(store.join(all, 2)).toHaveLength(4)
  expect(batches(root)).toHaveLength(1)
  expect(batches(root)[0]).not.toBeInstanceOf(InstancedMesh)
})

test('dense batches publish the visible union on join, growth, hide, swap and release', () => {
  const { root, meshes } = setup('item', 34)
  const shape = new BoxGeometry(1, 1, 1, 12, 12, 12)
  for (const [index, mesh] of meshes.entries()) {
    mesh.geometry = shape
    mesh.position.y = index + 1
    mesh.updateMatrixWorld(true)
  }
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  const all = meshes.map((_, i) => candidate(`item_${i}`))
  const check = (bottom: number, top: number) => {
    const mesh = instanceBatch(root)
    const expected = new Box3(new Vector3(-0.5, bottom, -0.5), new Vector3(0.5, top, 0.5))
    expect(mesh.boundingBox).toEqual(expected)
    expect(mesh.boundingSphere?.center).toEqual(expected.getCenter(new Vector3()))
    expect(mesh.boundingSphere?.radius).toBeCloseTo(Math.hypot(1, top - bottom, 1) / 2)
    expect(shape.boundingBox?.max.y).toBe(0.5)
  }
  store.join(all.slice(0, 32), 2)
  check(0.5, 32.5)
  store.setNodeVisibility(['item_0'], () => false, { preserveBatchVersion: true })
  check(1.5, 32.5)
  store.setNodeVisibility(['item_0', 'item_31'], (id) => id !== 'item_31')
  check(0.5, 31.5)
  store.join(all.slice(32), 2)
  check(0.5, 34.5)
  store.release('item_33')
  // An eye update can reveal a placement before the pending release flushes.
  store.setNodeVisibility(['item_31'], () => true)
  check(0.5, 33.5)
  store.flushReleases()
  check(0.5, 33.5)
  store.setVisibility(() => false)
  expect(instanceBatch(root).boundingBox?.isEmpty()).toBe(true)
  store.setNodeVisibility(['item_3'], () => true)
  check(3.5, 4.5)
})
