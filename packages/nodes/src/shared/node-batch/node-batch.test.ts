import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  type BatchableConfig,
  BlockNode,
  initSpatialGridSync,
  itemClipRegistry,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  spatialGridManager,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import * as viewerExports from '@pascal-app/viewer'
import { SCENE_LAYER, useViewer } from '@pascal-app/viewer'
import {
  BackSide,
  type BatchedMesh,
  BoxGeometry,
  Color,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
} from 'three'
import {
  combinePaintPreviews,
  createPaintPreviewOwner,
} from '../../../../editor/src/lib/paint-preview-owner'
import { commitPaintScopeFanout } from '../../../../editor/src/lib/paint-scope'
import { applyShadowOnly, clearShadowOnly } from '../../../../viewer/src/lib/shadow-only'
import { isWallInitialBuildActive } from '../../../../viewer/src/systems/wall/wall-system'
import { blockDefinition } from '../../block/definition'
import { buildBlockGeometry } from '../../block/geometry'
import { blockPaint } from '../../block/paint'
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
    nodeRegistry._register({ kind, schemaVersion: 1, capabilities: { batchable } } as never)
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
  sceneRegistry.byType.level.add('level_test')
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
      level_test: { id: 'level_test', type: 'level', children: [] },
      ...Object.fromEntries(
        meshes.map((_, index) => {
          const id = `${kind}_${index}`
          return [id, { id, type: kind, parentId: 'level_test', visible: true, children: [] }]
        }),
      ),
    },
  } as never)
  return { root, meshes, material }
}

function candidate(id: string) {
  const result = collectBatchCandidate(id)
  if (!result) throw new Error(`Expected candidate: ${id}`)
  return result
}

function batches(root: Group) {
  return root.children.filter((child) => child.name === 'item-batch') as BatchedMesh[]
}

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
    const matrix = new Matrix4()
    const batch = batches(root)[0]!
    const translations = []
    for (let i = 0; i < batch.instanceCount; i++) {
      if (batch.getMatrixAt(i, matrix)) translations.push(matrix.elements[12])
    }
    expect(translations).toContain(5)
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
            parentId: 'level_test',
            visible: true,
            children: ids,
          },
          ...Object.fromEntries(
            ids.map((id) => [id, { ...nodes[id as AnyNodeId], parentId: 'wall_host' }]),
          ),
        },
      } as never)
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
  expect(collectBatchCandidate('item_0')).toBeNull()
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
  expect(collectBatchCandidate('item_0')).toBeNull()
  itemClipRegistry.delete('item_0')
})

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
  const records = (
    store as unknown as { batches: Map<string, { used: { vertices: number; indices: number } }> }
  ).batches
  const used = { ...records.values().next().value!.used }
  const range = { ...batch.getGeometryRangeAt(0)! }
  const replace = spyOn(batch, 'setGeometryAt')
  const bytes = store.stats().geometryBytesCopied
  store.release('slab_0')
  meshes[0]!.geometry = new BoxGeometry(2, 1, 1)
  store.join([candidate('slab_0')], 1)
  expect(batches(root)[0]).toBe(batch)
  expect(replace).toHaveBeenCalledTimes(1)
  expect(records.values().next().value!.used).toEqual(used)
  expect(batch.getGeometryRangeAt(0)).toEqual(range)
  expect(store.stats().overflowRebuilds).toBe(0)
  expect(store.stats().geometryReplacements).toBe(1)
  expect(store.stats().geometryBytesCopied).toBeGreaterThan(bytes)
  replace.mockRestore()
})

test('surface slot overflow rebuilds once from live reservations, reclaiming released allocations', () => {
  const { root, meshes } = setup('slab', 12)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`slab_${i}`)),
    1,
  )
  const old = batches(root)[0]!
  for (let i = 0; i < 11; i++) store.release(`slab_${i}`)
  meshes[0]!.geometry = new BoxGeometry(2, 1, 1, 12, 12, 12)
  store.join([candidate('slab_0')], 1)
  const batch = batches(root)[0]!
  expect(batch).not.toBe(old)
  expect(store.stats().overflowRebuilds).toBe(1)
  const liveVertices =
    Math.max(36, Math.ceil(meshes[0]!.geometry.attributes.position!.count * 1.25)) + 36
  expect(batch.geometry.attributes.position!.count).toBe(liveVertices * 2)
  expect(batch.instanceCount).toBe(2)
})

test('N releases in a frame delete once per instance and publish stats once', () => {
  const { root, meshes } = setup('slab', 20)
  settle()
  const batch = batches(root)[0]!
  const deletion = spyOn(batch, 'deleteInstance')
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
  expect(deletion).toHaveBeenCalledTimes(15)
  expect(batch.instanceCount).toBe(5)
  expect(publish).toHaveBeenCalledTimes(1)
  expect(publish.mock.calls[0]![0].instances).toBe(5)
  deletion.mockRestore()
  publish.mockRestore()
  flush.mockRestore()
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

test('level surfaces wait through wall override, wall queue drain and quiet, then join in one wave', () => {
  const { root, meshes } = setup('slab', 6)
  const level2 = new Group()
  sceneRegistry.nodes.set('level_second', level2)
  sceneRegistry.byType.level.add('level_second')
  const nodes = {
    ...useScene.getState().nodes,
    wall_drag: { id: 'wall_drag', type: 'wall', parentId: 'level_test', children: [] },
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
  const queue = spyOn(viewerExports, 'getPendingWallRebuildCount').mockImplementation(() => pending)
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
  useLiveNodeOverrides.getState().clearAll()
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  pending = 0
  frame()
  now += 179
  frame()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  join.mockClear()
  now += 2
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

test('deleting the last members schedules empty-container expiry without a rejoin candidate', () => {
  const { root } = setup('slab', 3)
  settle()
  const batch = batches(root)[0]!
  if (wakeRef.current) clearTimeout(wakeRef.current)
  wakeRef.current = null
  for (let i = 0; i < 3; i++) {
    sceneRegistry.nodes.delete(`slab_${i}`)
    sceneRegistry.byType.slab.delete(`slab_${i}`)
  }
  frame()
  expect(batch.instanceCount).toBe(0)
  expect(batches(root)).toHaveLength(1)
  expect(wakeRef.current).not.toBeNull()
  now += 181
  frame()
  expect(batches(root)).toHaveLength(0)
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
  'dirty hosts retain the global quiet clock with initial build = %s (drain batching deferred)',
  (initial) => {
    const { root } = setup('item')
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        wall_host: {
          id: 'wall_host',
          type: 'wall',
          parentId: 'level_test',
          children: ['door_hosted'],
        },
        door_hosted: { id: 'door_hosted', type: 'door', parentId: 'wall_host', children: [] },
      },
    } as never)
    useScene.setState({ hydrationToken: initial ? {} : null })
    expect(isWallInitialBuildActive()).toBe(initial)
    frame()
    for (const time of [100, 200, 300]) {
      now = time
      useScene.getState().dirtyNodes.add('wall_host' as never)
      captureChangedNodes()
      useScene.getState().dirtyNodes.clear()
      frame()
      expect(batches(root)).toHaveLength(0)
    }
    now = 479
    frame()
    expect(batches(root)).toHaveLength(0)
    now = 481
    frame()
    expect(batches(root)).toHaveLength(1)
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
    meshes[1]!.material = [material, material]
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
  expect([0, 1, 2, 3].map((id) => batch.getVisibleAt(id))).toEqual([true, true, true, true])
  const geometry = batch.geometry
  useViewer.getState().setXrayFamily('items')
  expect([0, 1, 2, 3].map((id) => batch.getVisibleAt(id))).toEqual([true, true, false, false])
  const writes = spyOn(batch, 'setVisibleAt')
  frame()
  frame()
  expect(writes).not.toHaveBeenCalled()
  writes.mockRestore()
  expect(batches(root)[0]).toBe(batch)
  expect(batch.geometry).toBe(geometry)
  expect([0, 1, 2, 3].map((id) => batch.getVisibleAt(id))).toEqual([true, true, false, false])
  useViewer.getState().setWalkthroughMode(true)
  frame()
  expect([0, 1, 2, 3].map((id) => batch.getVisibleAt(id))).toEqual([true, true, true, true])
  useViewer.getState().setWalkthroughMode(false)
  useViewer.getState().setXrayFamily(null)
  frame()
  expect(batches(root)[0]).toBe(batch)
  expect([0, 1, 2, 3].map((id) => batch.getVisibleAt(id))).toEqual([true, true, true, true])
})

test('shelf and block paint previews release batched targets and rejoin on restore', () => {
  registerBatchable({
    shelf: shelfDefinition.capabilities.batchable!,
    block: blockDefinition.capabilities.batchable!,
  })
  const { root, meshes } = setup('shelf', 4)
  for (const mesh of meshes) {
    mesh.userData.__fromGeometry = true
    mesh.userData.slotId = 'body'
  }
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  const shelfNode = useScene.getState().nodes.shelf_0!
  const restoreShelf = shelfPaint.applyPreview({
    node: shelfNode,
    role: 'body',
    material: { preset: 'custom', properties: { color: '#ff0000' } },
    materialPreset: undefined,
    root: meshes[0]!,
  })
  expect(restoreShelf).toBeFunction()
  expect(isSlotPaintPreviewActive('shelf_0')).toBe(true)
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  restoreShelf?.()
  expect(isSlotPaintPreviewActive('shelf_0')).toBe(false)
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)

  // Verify block paint preview also releases batched targets.
  const blockGroup = new Group()
  const blockMesh = new Mesh(new BoxGeometry(), meshes[0]!.material)
  blockMesh.userData.__fromGeometry = true
  blockMesh.userData.slotId = 'body'
  blockGroup.add(blockMesh)
  root.add(blockGroup)
  const blockNode = BlockNode.parse({ id: 'block_prev', parentId: 'level_test' })
  sceneRegistry.nodes.set(blockNode.id, blockGroup)
  sceneRegistry.byType.block.add(blockNode.id)
  useScene.setState({
    nodes: { ...useScene.getState().nodes, [blockNode.id]: blockNode },
  } as never)
  settle()
  expect(blockMesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
  const restoreBlock = blockPaint.applyPreview({
    node: blockNode,
    role: 'body',
    material: { preset: 'custom', properties: { color: '#00ff00' } },
    materialPreset: undefined,
    root: blockGroup,
  })
  expect(restoreBlock).toBeFunction()
  expect(blockMesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
  restoreBlock?.()
  settle()
  expect(blockMesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test('hideNodeForPreview releases batched MEP nodes while hidden and re-batches on restore', () => {
  registerBatchable({ 'pipe-fitting': staticBatchable })
  const { root, meshes } = setup('pipe-fitting', 4)
  settle()
  const batch = batches(root)[0]!
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
  expect(batch.getVisibleAt(0)).toBe(true)

  const restore = hideNodeForPreview('pipe-fitting_0')
  expect(meshes[0]!.visible).toBe(false)
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(batch.getVisibleAt(0)).toBe(false)

  // Stays out of the batch across settle windows while hidden.
  settle()
  expect(meshes[0]!.visible).toBe(false)
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)

  // Restoring (e.g. Esc cancel) reveals and re-queues into the batch.
  restore()
  expect(meshes[0]!.visible).toBe(true)
  settle()
  expect(meshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(false)
})

test('repeated edits on staticBatchable nodes reclaim dead geometry slots without overflow rebuilds', () => {
  registerBatchable({ block: blockDefinition.capabilities.batchable! })
  const { root, meshes } = setup('block', 4)
  const store = new NodeBatchStore(() => root)
  stores.push(store)
  store.join(
    meshes.map((_, i) => candidate(`block_${i}`)),
    1,
  )
  expect(store.stats().overflowRebuilds).toBe(0)
  // Repeatedly replace block_0 with a fresh geometry UUID of the same vertex size.
  for (let i = 0; i < 60; i++) {
    store.release('block_0')
    meshes[0]!.geometry.dispose()
    meshes[0]!.geometry = new BoxGeometry(1 + i * 0.01, 1, 1)
    store.join([candidate('block_0')], 1)
  }
  expect(store.stats().overflowRebuilds).toBe(0)
  expect(store.stats().instances).toBe(4)
})

test('node-batch increments viewer GPU work counters only when active', () => {
  viewerExports.resetGpuWorkCounters()
  registerBatchable({ slab: staticBatchable })
  const { root, meshes } = setup('slab', 4)
  const store = new NodeBatchStore(() => root)
  stores.push(store)

  // With ?perf off, batch operations leave viewer GPU work counters untouched.
  store.join(
    meshes.map((_, i) => candidate(`slab_${i}`)),
    1,
  )
  store.release('slab_0')
  expect(viewerExports.readGpuWorkCounters()).toMatchObject({
    batchReleases: 0,
    batchMerges: 0,
    batchRebuilds: 0,
  })

  // Activating counters records subsequent merges, releases and BatchedMesh rebuilds.
  viewerExports.installGpuWorkCounters({ createRenderPipeline: () => ({}) })
  try {
    store.join([candidate('slab_0')], 1)
    expect(viewerExports.readGpuWorkCounters()).toMatchObject({
      batchReleases: 0,
      batchMerges: 1,
      batchRebuilds: 0,
    })

    store.release('slab_0')
    store.flushReleases()
    expect(viewerExports.readGpuWorkCounters().batchReleases).toBe(1)

    // Overflowing the batch geometry capacity replaces the BatchedMesh and counts a rebuild.
    meshes[0]!.geometry.dispose()
    meshes[0]!.geometry = new BoxGeometry(1, 1, 1, 20, 20, 20)
    store.join([candidate('slab_0')], 1)
    expect(viewerExports.readGpuWorkCounters()).toMatchObject({
      batchReleases: 1,
      batchMerges: 2,
      batchRebuilds: 1,
    })
  } finally {
    viewerExports.resetGpuWorkCounters()
  }
})

test('same-shape rebuilds never release and rejoining an unchanged shape reuses its slot without rebuilding', () => {
  viewerExports.resetGpuWorkCounters()
  viewerExports.installGpuWorkCounters({ createRenderPipeline: () => ({}) })
  try {
    const { root, meshes, material } = setup('slab', 8)
    // Put slab_0 inside a parent group like GeometrySystem mounts.
    const slabGroup = new Group()
    const initialChild = new Mesh(new BoxGeometry(1, 1, 1), material)
    slabGroup.add(initialChild)
    root.remove(meshes[0]!)
    root.add(slabGroup)
    sceneRegistry.nodes.set('slab_0', slabGroup)

    settle()
    const batch = batches(root)[0]!
    expect(initialChild.layers.isEnabled(SCENE_LAYER)).toBe(false)

    const beforeNoop = viewerExports.readGpuWorkCounters()
    // Rebuild slab_0 with a fresh Mesh and fresh BufferGeometry UUID of identical shape.
    slabGroup.remove(initialChild)
    const identicalChild = new Mesh(new BoxGeometry(1, 1, 1), material)
    slabGroup.add(identicalChild)
    useScene.getState().dirtyNodes.add('slab_0' as never)
    captureChangedNodes()
    useScene.getState().dirtyNodes.clear()
    settle()

    const noopDelta = viewerExports.diffGpuWorkCounters(
      beforeNoop,
      viewerExports.readGpuWorkCounters(),
    )
    expect(noopDelta).toMatchObject({ batchReleases: 0, batchMerges: 0, batchRebuilds: 0 })
    expect(batches(root)[0]).toBe(batch)
    // The replacement mesh was draw-hidden so it never double-draws over the batch.
    expect(identicalChild.layers.isEnabled(SCENE_LAYER)).toBe(false)

    // Releasing one node whose geometry shape hash is unchanged reuses its packed slot
    // without copying geometry bytes or rebuilding the BatchedMesh.
    const blockRoot = new Group()
    const localStore = new NodeBatchStore(() => blockRoot)
    stores.push(localStore)
    registerBatchable({ block: blockDefinition.capabilities.batchable! })
    const blockMeshes = Array.from({ length: 6 }, (_, i) => {
      const m = new Mesh(new BoxGeometry(1, 1, 1), material)
      blockRoot.add(m)
      return m
    })
    localStore.join(
      blockMeshes.map((mesh, i) => ({
        nodeId: `b_${i}`,
        levelId: 'level_b',
        entries: [
          {
            nodeId: `b_${i}`,
            levelId: 'level_b',
            mesh,
            geometry: mesh.geometry,
            material,
            castShadow: false,
            receiveShadow: false,
            matrixInLevel: new Matrix4().makeTranslation(i, 0, 0),
          },
        ],
      })),
      1,
    )
    const blockBatch = batches(blockRoot)[0]!
    const bytesBefore = localStore.stats().geometryBytesCopied
    const beforeRejoin = viewerExports.readGpuWorkCounters()
    localStore.release('b_0')
    localStore.flushReleases()
    blockMeshes[0]!.geometry.dispose()
    blockMeshes[0]!.geometry = new BoxGeometry(1, 1, 1)
    localStore.join(
      [
        {
          nodeId: 'b_0',
          levelId: 'level_b',
          entries: [
            {
              nodeId: 'b_0',
              levelId: 'level_b',
              mesh: blockMeshes[0]!,
              geometry: blockMeshes[0]!.geometry,
              material,
              castShadow: false,
              receiveShadow: false,
              matrixInLevel: new Matrix4().makeTranslation(10, 0, 0),
            },
          ],
        },
      ],
      1,
    )
    const rejoinDelta = viewerExports.diffGpuWorkCounters(
      beforeRejoin,
      viewerExports.readGpuWorkCounters(),
    )
    expect(batches(blockRoot)[0]).toBe(blockBatch)
    expect(rejoinDelta).toMatchObject({ batchReleases: 1, batchMerges: 1, batchRebuilds: 0 })
    expect(localStore.stats().geometryBytesCopied).toBe(bytesBefore)
    expect(localStore.stats().overflowRebuilds).toBe(0)
  } finally {
    viewerExports.resetGpuWorkCounters()
  }
})

test('one-wall edit in a multi-room scene with many batched items releases and merges only affected nodes', () => {
  viewerExports.resetGpuWorkCounters()
  viewerExports.installGpuWorkCounters({ createRenderPipeline: () => ({}) })
  let stopSpatialSync: (() => void) | null = null
  try {
    const levelId = 'level_house' as AnyNodeId
    const levelRoot = new Group()
    sceneRegistry.nodes.set(levelId, levelRoot)
    sceneRegistry.byType.level.add(levelId)

    const material = new MeshBasicMaterial({ side: BackSide })
    const nodes: Record<string, AnyNode> = {}
    const levelChildren: string[] = []

    // 10 walls: wall_0..wall_3 bound Room A ([0..4]×[0..4]); wall_4..wall_9 are distant rooms.
    const wallCoords: Array<[[number, number], [number, number]]> = [
      [
        [0, 0],
        [4, 0],
      ],
      [
        [4, 0],
        [4, 4],
      ],
      [
        [4, 4],
        [0, 4],
      ],
      [
        [0, 4],
        [0, 0],
      ],
      [
        [20, 0],
        [24, 0],
      ],
      [
        [24, 0],
        [24, 4],
      ],
      [
        [24, 4],
        [20, 4],
      ],
      [
        [20, 4],
        [20, 0],
      ],
      [
        [30, 0],
        [34, 0],
      ],
      [
        [34, 0],
        [34, 4],
      ],
    ]
    const wallGroups = new Map<string, Group>()
    const openingMeshes = new Map<string, Mesh>()
    for (let w = 0; w < wallCoords.length; w++) {
      const [start, end] = wallCoords[w]!
      const wallId = `wall_${w}` as AnyNodeId
      const wallGroup = new Group()
      wallGroup.position.set(start[0], 0, start[1])
      levelRoot.add(wallGroup)
      sceneRegistry.nodes.set(wallId, wallGroup)
      sceneRegistry.byType.wall.add(wallId)
      wallGroups.set(wallId, wallGroup)

      // Host 2 doors and 1 window on every wall (30 openings total across 10 walls).
      const wallChildIds: string[] = []
      for (let k = 0; k < 3; k++) {
        const kind = k < 2 ? 'door' : 'window'
        const openingId = `${kind}_${w}_${k}` as AnyNodeId
        wallChildIds.push(openingId)
        const openingMesh = new Mesh(new BoxGeometry(0.9, 2.1, 0.1), material)
        openingMesh.position.set(1 + k * 1.1, 1.05, 0)
        wallGroup.add(openingMesh)
        sceneRegistry.nodes.set(openingId, openingMesh)
        sceneRegistry.byType[kind].add(openingId)
        openingMeshes.set(openingId, openingMesh)
        nodes[openingId] = {
          id: openingId,
          type: kind,
          parentId: wallId,
          visible: true,
          children: [],
        } as unknown as AnyNode
      }
      nodes[wallId] = WallNode.parse({
        id: wallId,
        parentId: levelId,
        start,
        end,
        thickness: 0.12,
        children: wallChildIds,
      })
      levelChildren.push(wallId)
    }

    // 20 batched items + 6 batched slabs (only slab_0 belongs to Room A).
    const itemMeshes: Mesh[] = []
    for (let i = 0; i < 20; i++) {
      const itemId = `item_house_${i}` as AnyNodeId
      const mesh = new Mesh(new BoxGeometry(0.6, 0.8, 0.6), material)
      mesh.position.set(10 + i, 0.4, 10)
      mesh.userData.itemModelSettled = true
      levelRoot.add(mesh)
      sceneRegistry.nodes.set(itemId, mesh)
      sceneRegistry.byType.item.add(itemId)
      itemMeshes.push(mesh)
      nodes[itemId] = {
        id: itemId,
        type: 'item',
        parentId: levelId,
        visible: true,
        position: [10 + i, 0.4, 10],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        asset: { dimensions: [0.6, 0.8, 0.6] },
        children: [],
      } as unknown as AnyNode
      levelChildren.push(itemId)
    }

    const slabMeshes: Mesh[] = []
    for (let i = 0; i < 6; i++) {
      const slabId = `slab_house_${i}` as AnyNodeId
      const mesh = new Mesh(new BoxGeometry(4, 0.1, 4), material)
      mesh.position.set(i * 10, 0, 0)
      levelRoot.add(mesh)
      sceneRegistry.nodes.set(slabId, mesh)
      sceneRegistry.byType.slab.add(slabId)
      slabMeshes.push(mesh)
      nodes[slabId] = {
        id: slabId,
        type: 'slab',
        parentId: levelId,
        visible: true,
        elevation: 0.05,
        thickness: 0.05,
        polygon: [
          [i * 10, 0],
          [i * 10 + 4, 0],
          [i * 10 + 4, 4],
          [i * 10, 4],
        ],
        holes: [],
        children: [],
      } as unknown as AnyNode
      levelChildren.push(slabId)
    }

    const roomZone = ZoneNode.parse({
      id: 'zone_room_a',
      name: 'Room A',
      parentId: levelId,
      spaceRole: 'room',
      polygon: [
        [0.06, 0.06],
        [3.94, 0.06],
        [3.94, 3.94],
        [0.06, 3.94],
      ],
    })
    nodes[roomZone.id] = roomZone
    levelChildren.push(roomZone.id)
    nodes[levelId] = LevelNode.parse({ id: levelId, children: levelChildren })

    useScene.setState({ nodes, rootNodeIds: [levelId], dirtyNodes: new Set() } as never)
    spatialGridManager.clear()
    stopSpatialSync = initSpatialGridSync()
    useScene.setState({ dirtyNodes: new Set() })
    settle()

    // Confirm all 56 batchable nodes (30 openings + 20 items + 6 slabs) are batched.
    for (const mesh of openingMeshes.values())
      expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
    for (const mesh of itemMeshes) expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
    for (const mesh of slabMeshes) expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)

    const beforeEdit = viewerExports.readGpuWorkCounters()

    // Move wall_0 by +0.5 in Z, reshape Room A's zone polygon, and rebuild slab_house_0.
    // spatial-grid-sync marks Room A's bounding walls dirty (leaving distant walls clean),
    // and only wall_0's group actually moved.
    const currentNodes = useScene.getState().nodes
    useScene.setState({
      nodes: {
        ...currentNodes,
        wall_0: {
          ...currentNodes.wall_0!,
          start: [0, 0.5],
          end: [4, 0.5],
        },
        [roomZone.id]: {
          ...roomZone,
          polygon: [
            [0.06, 0.56],
            [3.94, 0.56],
            [3.94, 3.94],
            [0.06, 3.94],
          ],
        },
      } as never,
    })
    useScene.getState().markDirty('wall_0' as AnyNodeId)
    useScene.getState().markDirty('slab_house_0' as AnyNodeId)

    // Distant walls were never dirtied by the room-zone update.
    expect(useScene.getState().dirtyNodes.has('wall_4' as AnyNodeId)).toBe(false)
    expect(useScene.getState().dirtyNodes.has('wall_9' as AnyNodeId)).toBe(false)

    // Priority 1 captures dirty nodes (including bounding walls wall_1..wall_3 whose openings did not move).
    captureChangedNodes()
    // Priority 2/4 systems apply wall_0's new position and slab_house_0's reshaped geometry.
    wallGroups.get('wall_0')!.position.set(0, 0, 0.5)
    slabMeshes[0]!.geometry.dispose()
    slabMeshes[0]!.geometry = new BoxGeometry(4, 0.1, 3.5)
    useScene.getState().dirtyNodes.clear()

    // Priority 5 releases only the 3 openings on moved wall_0 + reshaped slab_house_0.
    frame()
    for (const id of ['door_0_0', 'door_0_1', 'window_0_2']) {
      expect(openingMeshes.get(id)!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    }
    expect(slabMeshes[0]!.layers.isEnabled(SCENE_LAYER)).toBe(true)
    // Openings on unmoved bounding walls (wall_1..wall_3) and distant walls stayed batched.
    for (let w = 1; w < wallCoords.length; w++) {
      for (const kind of [`door_${w}_0`, `door_${w}_1`, `window_${w}_2`]) {
        expect(openingMeshes.get(kind)!.layers.isEnabled(SCENE_LAYER)).toBe(false)
      }
    }
    for (const mesh of itemMeshes) expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)
    for (const mesh of slabMeshes.slice(1)) expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(false)

    // Settle and check viewer-level GPU work counters: only the 4 affected nodes released & merged.
    now += 181
    frame()
    const editDelta = viewerExports.diffGpuWorkCounters(
      beforeEdit,
      viewerExports.readGpuWorkCounters(),
    )
    expect(editDelta).toMatchObject({
      batchReleases: 4,
      batchMerges: 4,
      batchRebuilds: 0,
    })

    // Undo: move wall_0 back, restore Room A's zone polygon and slab_house_0 geometry.
    const beforeUndo = viewerExports.readGpuWorkCounters()
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        wall_0: currentNodes.wall_0!,
        [roomZone.id]: roomZone,
      } as never,
    })
    useScene.getState().markDirty('wall_0' as AnyNodeId)
    useScene.getState().markDirty('slab_house_0' as AnyNodeId)

    expect(useScene.getState().dirtyNodes.has('wall_4' as AnyNodeId)).toBe(false)
    expect(useScene.getState().dirtyNodes.has('wall_9' as AnyNodeId)).toBe(false)

    captureChangedNodes()
    wallGroups.get('wall_0')!.position.set(0, 0, 0)
    slabMeshes[0]!.geometry.dispose()
    slabMeshes[0]!.geometry = new BoxGeometry(4, 0.1, 4)
    useScene.getState().dirtyNodes.clear()

    frame()
    now += 181
    frame()
    const undoDelta = viewerExports.diffGpuWorkCounters(
      beforeUndo,
      viewerExports.readGpuWorkCounters(),
    )
    expect(undoDelta).toMatchObject({
      batchReleases: 4,
      batchMerges: 4,
      batchRebuilds: 0,
    })
  } finally {
    stopSpatialSync?.()
    spatialGridManager.clear()
    viewerExports.resetGpuWorkCounters()
  }
})
