import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  type BatchableConfig,
  BlockNode,
  ColumnNode,
  DoorNode,
  elementBaseKind,
  initSpatialGridSync,
  itemClipRegistry,
  LevelNode,
  nodeRegistry,
  PipeFittingNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  sceneRegistry,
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
import { notifyUserEditCommitted, SCENE_LAYER, useViewer } from '@pascal-app/viewer'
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
    try {
      clearShadowOnly(root)
      root.visible = true
      useViewer.setState({ levelsRevealing: ['level_test'] })
      frame()
      expect(wakeRef.current).not.toBeNull()
      now += 181
      frame()
      expect(join).toHaveBeenCalledTimes(1)
      expect(join.mock.calls[0]![0].map(({ nodeId }) => nodeId)).toEqual(['ceiling_0'])
      settle()
      join.mockClear()

      hide()
      useViewer.setState({ levelsRevealing: [] })
      frame()
      expect(wakeRef.current).not.toBeNull()
      now += 181
      frame()
      expect(join).toHaveBeenCalledTimes(1)
      expect(join.mock.calls[0]![0].map(({ nodeId }) => nodeId)).toEqual(
        visibility === 'shadow-only' ? [] : ['ceiling_0'],
      )
    } finally {
      join.mockRestore()
    }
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
  sceneRegistry.byType.level.add('level_second')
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
    sceneRegistry.byType.slab.delete(`slab_${i}`)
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
    material: { preset: 'custom', properties: { color: '#ff0000' } },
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
  expect(batch.getVisibleAt(0)).toBe(false)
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
  let stopSpatialSync: (() => void) | null = null
  counting(() => {
    const levelId = 'level_house' as AnyNodeId
    const levelRoot = new Group()
    sceneRegistry.nodes.set(levelId, levelRoot)
    sceneRegistry.byType.level.add(levelId)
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
      sceneRegistry.byType.wall.add(id)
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
    stopSpatialSync = initSpatialGridSync()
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
  })
  stopSpatialSync?.()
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

test('a committed move retains its fast window while a wall producer has not delivered geometry', () => {
  const { meshes } = setup('item', 8)
  settle()
  now += 10_000
  notifyUserEditCommitted()
  now += 181
  let pending = 1
  const queue = spyOn(viewerExports, 'getPendingWallRebuildCount').mockImplementation(() => pending)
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

test('exact layers keep a shared batch, filter per source and restore without rebuilding', () => {
  const { root, meshes } = setup()
  const visible = (batch: BatchedMesh) => meshes.map((_, i) => batch.getVisibleAt(i))
  try {
    viewerExports.applyIsolation(['ceiling_0', 'ceiling_2'], true)
    settle()
    viewerExports.refreshIsolation(root)()
    expect(batches(root)).toHaveLength(1)
    const batch = batches(root)[0]!
    expect(batch.layers.isEnabled(SCENE_LAYER)).toBe(true)
    expect(visible(batch)).toEqual([true, false, true, false])
    expect(meshes[1]!.layers.isEnabled(viewerExports.BATCHED_LAYER)).toBe(false)
    expect(meshes[0]!.layers.isEnabled(viewerExports.BATCHED_LAYER)).toBe(true)
    const restore = viewerExports.temporarilyShowPresentation(root)
    expect(visible(batch)).toEqual([true, true, true, true])
    restore()
    expect(visible(batch)).toEqual([true, false, true, false])
    viewerExports.applyIsolation(['ceiling_1'], true)
    frame()
    expect(visible(batch)).toEqual([false, true, false, false])
    viewerExports.clearIsolation()
    expect(visible(batch)).toEqual([true, true, true, true])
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
    const shown = () => meshes.flatMap((_, i) => (batch.getVisibleAt(i) ? [i] : []))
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
