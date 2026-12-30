import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  artifactUrl,
  ClassElementNode,
  DoorNode,
  ElementNode,
  elementBaseKind,
  emitter,
  FREE_ELEMENT_CLASSES,
  ItemNode,
  initSpatialGridSync,
  LevelNode,
  loadPlugin,
  nodeRegistry,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
} from '@pascal-app/core'
import type { AssetTiers } from '@pascal-app/core/registry'
import { getRootState } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import {
  BoxGeometry,
  Group,
  type Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  type Scene,
  Sphere,
  Vector3,
} from 'three'
import { multiLevelWallFixture } from '../../../../../fixtures/multi-level-wall'
import type { ViewerEngine } from '../../engine'
import { DocumentCompiler } from '../../engine/compiler/document-compiler'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { CompilerStandIn } from '../../engine/compiler/stand-in'
import { FrameWorkBudget } from '../../engine/frame-work-budget'
import { settleCompiledFrames } from '../../lib/compiled-frame-sync'
import { readCompilerCensus } from '../../lib/compiler-census'
import { getLayoutRevision, LayerPassIndex } from '../../lib/layer-pass'
import { SCENE_LAYER } from '../../lib/layers'
import { sanitizeOutlineObjects } from '../../lib/merged-outline-node'
import { readShadowLedger, requestShadowUpdate } from '../../lib/shadow-cache'
import {
  acquireLod0Lock,
  getViewerVisualBudget,
  lodStandIns,
  visualArtifact,
} from '../../lib/visual-lod'
import useViewer from '../../store/use-viewer'
import {
  getLegacyGeometryRevision,
  subscribeNodeGeometryRebuilds,
} from '../../systems/geometry/geometry-rebuild-notifications'
import { CompiledChildFrame, NodeChildren } from '../renderers/node-children'
import { CompilerBridge } from './compiler-bridge'
import { SceneReadyTracker } from './index'
import { PerfMonitor } from './perf-monitor'
import { OutlinerSync } from './selection-manager'
import { storeyMoveRevision } from './shadow-bounds-fit'
import { ViewerEngineContext } from './viewer-island'
import { readSceneGuard } from './viewer-render-resources'

// The scheduling/device boundary is inert; document compilation, React ownership and hooks are real.
function engineFixture(budget?: FrameWorkBudget) {
  const compiledRoot = new Group()
  const compiler = new RenderCompiler(compiledRoot)
  let invalidations = 0
  const camera = new PerspectiveCamera(50, 1, 0.1, 2000)
  let frameId = 0
  const frames = new Map<(dt: number, now: number) => void, string>()
  const engine = {
    initialPresentation: { complete: true },
    compiler,
    compiledRoot,
    renderer: {},
    prewarmMaterialTextures: () => undefined,
    camera,
    viewportSize: { width: 1000, height: 1000 },
    documentCompiler: undefined as DocumentCompiler | undefined,
    requestFrame() {},
    onFrame: (phase: string, frame: (dt: number, now: number) => void) => {
      frames.set(frame, phase)
      return () => frames.delete(frame)
    },
    invalidateShadows() {
      invalidations++
      requestShadowUpdate()
    },
    compileDocument(
      document: Parameters<ViewerEngine['compileDocument']>[0],
      adapter: Parameters<ViewerEngine['compileDocument']>[1],
    ) {
      const documentCompiler = new DocumentCompiler(compiler, document, {
        ...adapter,
        continueOnTasks: () => false,
        ...(budget && {
          frameBudget: () => budget,
          enqueueResult: (signal, run) =>
            void budget.enqueue({ ...document.revision(), generation: 0 }, 1, 0, 0, signal, run),
        }),
      })
      engine.documentCompiler = documentCompiler
      return () => documentCompiler.dispose()
    },
  }
  return {
    engine: engine as unknown as ViewerEngine,
    invalidations: () => invalidations,
    camera,
    frame: () => {
      frameId++
      for (const phase of ['pre', 'compile'])
        for (const [frame, owner] of frames) if (owner === phase) frame(1 / 60, frameId)
    },
  }
}

test('zero-part roots keep registration, events, outlines, child parent lookup and readiness', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const previousScene = useScene.getState()
  const previousViewer = useViewer.getState()
  const { engine, invalidations } = engineFixture()
  const subscriptions = spyOn(engine.compiler, 'subscribeOwnership')
  const geometry = new BoxGeometry()
  const root = ClassElementNode.parse({
    type: 'assembly',
    containedIn: null,
    id: 'element_empty',
    shapeSource: { kind: 'none' },
    position: [3, 0, 0],
  })
  const child = ElementNode.parse({
    bimClass: 'building-element-proxy',
    containedIn: null,
    id: 'element_child',
    parentId: root.id,
    partOf: { assemblyId: root.id, partId: 'child' },
    position: [2, 0, 0],
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  })
  root.children = [child.id]
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  let clicked: unknown
  const click = (event: unknown) => {
    clicked = event
  }
  emitter.on('node:click', click)
  try {
    await loadPlugin({
      id: 'fixture:bridge',
      apiVersion: 1,
      nodes: [
        {
          kind: 'element',
          schemaVersion: 1,
          schema: ElementNode,
          classKinds: { kinds: FREE_ELEMENT_CLASSES, schema: ClassElementNode },
          defaults: () => ({}),
          geometry: () => ({ parts: [] }),
          compiledGeometry: {
            dependencies: () => ({}),
            build: ({ node }: { node: typeof root }) => ({
              parts:
                node.shapeSource!.kind === 'none'
                  ? []
                  : [
                      {
                        partId: 'body',
                        materialSlot: 'body',
                        castShadow: true,
                        positions: geometry.attributes.position!.array,
                        normals: geometry.attributes.normal!.array,
                        indices: geometry.index!.array,
                        bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
                      },
                    ],
              materialSlots: [{ slotId: 'body', materialRef: '#ffffff' }],
              bounds:
                node.shapeSource.kind === 'none'
                  ? [0, 0, 0, 0, 0, 0]
                  : [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
              geometryHash: node.shapeSource.kind,
              detail: 'high',
              depsVersion: '1',
            }),
          },
        },
      ] as unknown as AnyNodeDefinition[],
    })
    useScene.getState().setScene({ [root.id]: root, [child.id]: child }, [root.id], {
      installedPlugins: ['fixture:bridge'],
    })
    useViewer.setState({
      selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [root.id] },
    })
    const ready: boolean[] = []
    renderer = await create(
      <ViewerEngineContext.Provider value={engine}>
        <CompilerBridge engine={engine} />
        <NodeChildren ids={[root.id]} />
        <OutlinerSync />
        <SceneReadyTracker onSceneReadyChange={(value) => ready.push(value)} />
      </ViewerEngineContext.Provider>,
    )
    // Before publication NodeChildren omits the pending leaf, retaining just its mixed frame.
    expect(sceneRegistry.nodes.has(child.id)).toBe(false)
    expect(subscriptions).toHaveBeenCalledTimes(1)
    await act(async () => {
      await engine.documentCompiler!.settle()
    })
    expect(engine.compiler.emptyNodes.has(root.id)).toBe(true)
    expect(engine.compiler.standIns.has(root.id)).toBe(false)
    const group = sceneRegistry.nodes.get(root.id)!
    expect(group).toBeInstanceOf(Group)
    expect(sceneRegistry.byType.assembly!.has(root.id)).toBe(true)
    // Root registry ownership is the readiness gate, even without root geometry.
    await act(async () => {
      await renderer!.advanceFrames(5, 1 / 60)
    })
    expect(ready).toContain(true)
    expect(useScene.getState().dirtyNodes.size).toBe(0)
    expect(useViewer.getState().outliner?.selectedObjects).toContain(group)
    engine.compiler.syncStandIn(child.id)
    const frame = engine.compiler.standIns.get(child.id)!
    expect(frame.position.x).toBe(2)
    await act(async () => {
      useViewer.setState({
        selection: { ...useViewer.getState().selection, selectedIds: [child.id] },
        hoveredId: child.id,
      })
    })
    const { selectedObjects, hoveredObjects } = useViewer.getState().outliner
    sanitizeOutlineObjects(selectedObjects)
    sanitizeOutlineObjects(hoveredObjects)
    expect(selectedObjects).toHaveLength(1)
    expect(selectedObjects[0]?.userData.nodeId).toBe(child.id)
    expect(hoveredObjects[0]).toBe(selectedObjects[0])
    await act(async () => useViewer.setState({ hoveredId: null, pointedIds: [child.id] }))
    sanitizeOutlineObjects(hoveredObjects)
    expect(hoveredObjects[0]).toBe(frame)
    expect(frame.parent).toBeNull()
    expect(frame.children).toHaveLength(0)
    const treeGroup = renderer.scene.find((node) => node.instance === group)
    await renderer.fireEvent(treeGroup, 'pointerUp', {
      button: 0,
      object: group,
      point: new Vector3(),
      stopPropagation() {},
    })
    expect(clicked).toMatchObject({ node: { id: root.id } })
    expect(invalidations()).toBeGreaterThan(0)
    const before = invalidations()
    const tint = new MeshStandardMaterial({ color: 'red' })
    engine.compiler.setOverride(child.id, tint)
    expect(invalidations()).toBe(before)
    const glass = new MeshStandardMaterial({ transparent: true, opacity: 0.2 })
    engine.compiler.setOverride(child.id, glass)
    expect(invalidations()).toBeGreaterThan(before)
    const afterOverride = invalidations()
    await act(async () => {
      useScene.getState().updateNode(child.id, { position: [4, 0, 0] })
      await engine.documentCompiler!.settle()
    })
    expect(invalidations()).toBeGreaterThan(afterOverride)
    tint.dispose()
    glass.dispose()
  } finally {
    await renderer?.unmount()
    engine.compiler.clear()
    subscriptions.mockRestore()
    emitter.off('node:click', click)
    restoreRegistry()
    useScene.setState(previousScene)
    useViewer.setState(previousViewer)
    geometry.dispose()
  }
})

test('a detached opening frame keeps subscriptions across renders and ignores unrelated gestures', async () => {
  const previous = useScene.getState()
  const { doc, building, walls, openings } = multiLevelWallFixture()
  const { engine } = engineFixture()
  const nodeId = walls[0]!.id,
    childId = openings[0]!.id
  useScene.setState({ nodes: doc.snapshot().nodes, rootNodeIds: [building.id] })
  const child = new Group()
  sceneRegistry.nodes.set(childId, child)
  const bounds = spyOn(child, 'updateWorldMatrix')
  const subscriptions = spyOn(engine.compiler, 'onFrameChange')
  const draw = () => (
    <ViewerEngineContext.Provider value={engine}>
      <CompiledChildFrame nodeId={nodeId} childId={childId}>
        <group />
      </CompiledChildFrame>
    </ViewerEngineContext.Provider>
  )
  const renderer = await create(draw())
  try {
    const count = subscriptions.mock.calls.length
    expect(count).toBeGreaterThan(0)
    expect(bounds).toHaveBeenCalled()
    bounds.mockClear()
    await renderer.update(draw())
    expect(subscriptions).toHaveBeenCalledTimes(count)
    useLiveTransforms.getState().set('item_elsewhere', { position: [1, 0, 1], rotation: 0 })
    useLiveNodeOverrides.getState().set('item_elsewhere', { name: 'unrelated' })
    expect(bounds).not.toHaveBeenCalled()
    useLiveTransforms.getState().set(building.id, { position: [1, 0, 0], rotation: 0 })
    expect(bounds).toHaveBeenCalledTimes(1)
  } finally {
    await renderer.unmount()
    bounds.mockRestore()
    subscriptions.mockRestore()
    sceneRegistry.nodes.delete(childId)
    useLiveTransforms.getState().clearAll()
    useLiveNodeOverrides.getState().clearAll()
    useScene.setState(previous, true)
  }
})

test('while a scene loads, the finish of each wall takes its own turn of the frame budget', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const previousScene = useScene.getState()
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  const { engine } = engineFixture(budget)
  const geometry = new BoxGeometry()
  const built: string[] = []
  const walls = Array.from({ length: 5 }, (_, i) =>
    WallNode.parse({ id: `wall_${i}`, parentId: 'level_ground', start: [0, i], end: [4, i] }),
  )
  const level = LevelNode.parse({ id: 'level_ground', children: walls.map((wall) => wall.id) })
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    await loadPlugin({
      id: 'fixture:walls',
      apiVersion: 1,
      nodes: [
        {
          kind: 'wall',
          elementBase: true,
          schemaVersion: elementBaseKind('wall')!.version,
          schema: WallNode,
          defaults: () => ({}),
          capabilities: {},
          compiledGeometry: {
            dependencies: () => ({ workerInputs: { children: [], cuts: { cutters: {} } } }),
            build: ({ node }: { node: WallNode }) => {
              now += 20
              built.push(node.id)
              return {
                parts: [
                  {
                    partId: 'body',
                    materialSlot: 'body',
                    positions: geometry.attributes.position!.array,
                    normals: geometry.attributes.normal!.array,
                    indices: geometry.index!.array,
                    bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
                  },
                ],
                materialSlots: [{ slotId: 'body', materialRef: '#ffffff' }],
                bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
                geometryHash: node.id,
                detail: 'high',
                depsVersion: '1',
              }
            },
          },
        },
      ] as unknown as AnyNodeDefinition[],
    })
    useScene
      .getState()
      .setScene(Object.fromEntries([level, ...walls].map((node) => [node.id, node])), [level.id], {
        installedPlugins: ['fixture:walls'],
      })
    renderer = await create(
      <ViewerEngineContext.Provider value={engine}>
        <CompilerBridge engine={engine} />
      </ViewerEngineContext.Provider>,
    )
    const compiler = engine.documentCompiler!
    const frame = async (drain = true) => {
      budget.beginFrame({
        epoch: { ...useScene.document.revision(), generation: 0 },
        deadline: now + 16,
        moving: false,
        capture: false,
        pass: 'beauty',
        viewport: { width: 1000, height: 1000, dpr: 1 },
        projection: 'perspective',
        clipping: [0.1, 2000],
        projectionMatrix: [],
        viewMatrix: [],
      })
      if (drain) budget.drain()
      void compiler.flush()
      await loaded()
    }
    while (compiler.census().pending) await frame(false)
    // All of them wait together now, and none was finished in the task that answered.
    expect(compiler.census().inFlight).toBe(walls.length)
    expect(built).toEqual([])
    for (let turn = 0; turn < 20 && compiler.pendingCount; turn++) {
      const before = built.length
      await frame()
      expect(built.length - before).toBeLessThanOrEqual(1)
    }
    expect(built).toHaveLength(walls.length)
    expect(walls.every((wall) => engine.compiler.identity.nodes.has(wall.id))).toBe(true)
  } finally {
    await renderer?.unmount()
    engine.compiler.clear()
    budget.dispose()
    restoreRegistry()
    useScene.setState(previousScene)
    geometry.dispose()
  }
})

test('a door that swings tells its room of a pose only, and no door costs the static scene its lists', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const previousScene = useScene.getState()
  const { engine } = engineFixture()
  const wall = WallNode.parse({
    id: 'wall_host',
    parentId: 'level_ground',
    start: [0, 0],
    end: [4, 0],
    children: ['door_swing'],
  })
  const door = DoorNode.parse({
    id: 'door_swing',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1, 0],
  })
  const level = LevelNode.parse({ id: 'level_ground', children: [wall.id] })
  const compiled = (kind: 'wall' | 'door', schema: unknown) => ({
    kind,
    elementBase: true,
    schemaVersion: elementBaseKind(kind)!.version,
    schema,
    defaults: () => ({}),
    capabilities: {},
    compiledGeometry: {
      dependencies: () => ({ workerInputs: { children: [], cuts: { cutters: {} } } }),
      build: ({ node }: { node: { id: string; width?: number; swingAngle?: number } }) => {
        const box = new BoxGeometry(1 + (node.width ?? 0), 1, 1).rotateY(node.swingAngle ?? 0)
        const { position, normal } = box.attributes
        return {
          parts: [
            {
              partId: 'body',
              materialSlot: 'body',
              positions: position!.array,
              normals: normal!.array,
              indices: box.index!.array,
              bounds: [-2, -2, -2, 2, 2, 2],
            },
          ],
          materialSlots: [{ slotId: 'body', materialRef: '#ffffff' }],
          bounds: [-2, -2, -2, 2, 2, 2],
          geometryHash: `${node.id}:${node.width}:${node.swingAngle}`,
          detail: 'high',
          depsVersion: '1',
        }
      },
    },
  })
  const notices: unknown[][] = []
  let stop = () => {}
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    await loadPlugin({
      id: 'fixture:doors',
      apiVersion: 1,
      nodes: [
        compiled('wall', WallNode),
        compiled('door', DoorNode),
      ] as unknown as AnyNodeDefinition[],
    })
    useScene
      .getState()
      .setScene({ [level.id]: level, [wall.id]: wall, [door.id]: door }, [level.id], {
        installedPlugins: ['fixture:doors'],
      })
    const legacy = getLegacyGeometryRevision()
    stop = subscribeNodeGeometryRebuilds((...notice) => notices.push(notice))
    renderer = await create(
      <ViewerEngineContext.Provider value={engine}>
        <CompilerBridge engine={engine} />
      </ViewerEngineContext.Provider>,
    )
    const publish = async (change?: Partial<DoorNode>) => {
      notices.length = 0
      if (change) useScene.getState().updateNode(door.id, change)
      await engine.documentCompiler!.settle()
      return notices.slice()
    }
    expect(await publish()).toEqual([[door.id, true, false]])
    expect(await publish({ swingAngle: 0.6 })).toEqual([[door.id, false, true]])
    expect(await publish({ width: door.width + 0.2 })).toEqual([[door.id, true, false]])
    expect(getLegacyGeometryRevision()).toBe(legacy)
  } finally {
    stop()
    await renderer?.unmount()
    engine.compiler.clear()
    restoreRegistry()
    useScene.setState(previousScene)
  }
})

const hash = (letter: string) => letter.repeat(64)

/** A compiled item scene with slabs: the item kind's floor lift and LOD sidecars are the real ones. */
/** The levels of a scripted item, as its kind's own adapter tells them. */
function scriptTiers(node: ItemNode): AssetTiers<ItemNode> | null {
  const { artifact, manifest } = node.source ?? {}
  if (!artifact || !manifest?.lods) return null
  const lods = manifest.lods
  return {
    bounds: () => manifest.bounds,
    lods,
    standIns: () => lodStandIns(lods),
    mesh(level) {
      const key = visualArtifact(lods, artifact, level)
      const file = key && artifactUrl(key)
      return file
        ? { key, file, load: (placed) => ({ ...placed, asset: { ...placed.asset, src: file } }) }
        : null
    },
  }
}

async function slabScene(nodes: AnyNode[], castsShadow = false) {
  const restoreRegistry = nodeRegistry._snapshot()
  const previousScene = useScene.getState()
  const fixture = engineFixture()
  const urls: string[] = []
  const stopGrid = initSpatialGridSync()
  await loadPlugin({
    id: 'fixture:slab-lod',
    apiVersion: 1,
    nodes: [
      {
        kind: 'level',
        schemaVersion: 1,
        schema: LevelNode,
        defaults: () => ({}),
        capabilities: {},
        dirtyTracking: false,
      },
      {
        kind: 'slab',
        elementBase: true,
        schemaVersion: elementBaseKind('slab')!.version,
        schema: SlabNode,
        defaults: () => ({}),
        capabilities: {},
      },
      {
        kind: 'item',
        schemaVersion: 1,
        schema: ItemNode,
        defaults: () => ({}),
        capabilities: {
          floorPlaced: {
            footprint: (node: ItemNode) => ({ dimensions: [1, 1, 1], rotation: node.rotation }),
            collides: true,
          },
        },
        compiledAsset: {
          eligible: () => true,
          tiers: scriptTiers,
          loadSphere: ({ position }: ItemNode, parent?: Matrix4) => {
            const sphere = new Sphere(new Vector3(...position), 0.9)
            return parent ? sphere.applyMatrix4(parent) : sphere
          },
          load: async (node: ItemNode) => {
            urls.push(node.asset.src)
            const root = new Group()
            const geometry = new BoxGeometry(
              castsShadow && node.asset.src.includes(hash('d')) ? 0.8 : 1,
            )
            geometry.clearGroups()
            const mesh = new Mesh(geometry, new MeshStandardMaterial())
            mesh.castShadow = castsShadow
            root.add(mesh)
            return { root, release() {} }
          },
        },
      },
    ] as unknown as AnyNodeDefinition[],
  })
  useScene.getState().setScene(
    Object.fromEntries(nodes.map((node) => [node.id, node])),
    nodes.filter((node) => !node.parentId).map((node) => node.id),
    { installedPlugins: ['fixture:slab-lod'] },
  )
  const renderer = await create(
    <ViewerEngineContext.Provider value={fixture.engine}>
      <CompilerBridge engine={fixture.engine} />
    </ViewerEngineContext.Provider>,
  )
  const settle = () =>
    act(async () => {
      fixture.frame()
      await fixture.engine.documentCompiler!.settle()
      fixture.frame()
      await fixture.engine.documentCompiler!.settle()
    })
  await settle()
  const slots = (id: string) =>
    [...fixture.engine.compiler.identity.slots.values()].filter(
      (slot) => slot.primitive.nodeId === id,
    )
  return {
    ...fixture,
    urls,
    settle,
    /** World height of the item's compiled frame, and of the stand-in picking reads. */
    liftOf(id: string) {
      const [slot] = slots(id)
      const standIn = fixture.engine.compiler.standIns.get(id)!
      return {
        primitive: new Vector3().setFromMatrixPosition(slot!.primitive.frame!).y,
        standIn: new Vector3().setFromMatrixPosition(standIn.matrixWorld).y,
      }
    },
    levelOf: (id: string) => slots(id).map((slot) => slot.primitive.visualLevel),
    async dispose() {
      await renderer.unmount()
      fixture.engine.compiler.clear()
      stopGrid()
      restoreRegistry()
      useScene.setState(previousScene)
    },
  }
}

function lodItem(id: string, parentId: string, position: [number, number, number]) {
  const cost = {
    storedBytes: 1024,
    geometryBytes: 128,
    drawGroups: 1,
    drawnTriangles: 12,
    storedTriangles: 12,
  }
  return ItemNode.parse({
    id,
    parentId,
    position,
    asset: {
      id: 'chaise',
      name: 'Chaise',
      category: 'misc',
      thumbnail: '',
      src: '/chaise.glb',
      dimensions: [1, 1, 1],
      source: 'library',
    },
    source: {
      kind: 'script',
      artifact: hash('a'),
      script: hash('c'),
      manifest: {
        triangles: 1200,
        bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: cost,
          lod1: { kind: 'mesh', artifact: hash('b'), slotIds: [], cost },
          lod2: { kind: 'mesh', artifact: hash('d'), slotIds: [], cost },
        },
      },
    },
  })
}

/** What the fixture loads has landed, and what follows it has begun. */
const loaded = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const square = (x: number, z: number, half = 2): [number, number][] => [
  [x - half, z - half],
  [x + half, z - half],
  [x + half, z + half],
  [x - half, z + half],
]

test('a scene with slabs compiles its LOD items: LOD0, LOD1 and LOD2 by distance, each at the slab height', async () => {
  const level = LevelNode.parse({ id: 'level_ground', children: ['slab_deck', 'item_chaise'] })
  const slab = SlabNode.parse({
    id: 'slab_deck',
    parentId: level.id,
    polygon: square(0, 0),
    elevation: 0.42,
  })
  const item = lodItem('item_chaise', level.id, [0, 0, 0])
  const scene = await slabScene([level, slab, item])
  try {
    expect(readCompilerCensus()).toMatchObject({
      pending: 0,
      pendingRows: 0,
      inFlight: 0,
      ready: 0,
      applying: false,
      pages: scene.engine.compiler.pages.size,
      scheduled: false,
      revision: useScene.document.revision(),
      residency: { pendingAssets: 0, prewarming: 0 },
    })
    expect(useScene.document.byKind('slab')).toHaveLength(1)
    // 1 m tall at 4 m fills the 1000 px view; at 20 m it is ~107 px tall, at 200 m ~11 px.
    for (const [distance, level, artifact] of [
      [4, 0, hash('a')],
      [30, 1, hash('b')],
      [200, 2, hash('d')],
      [30, 1, hash('b')],
      [4, 0, hash('a')],
    ] as const) {
      scene.camera.position.set(0, 0.92, distance)
      scene.camera.updateMatrixWorld()
      await scene.settle()
      expect(scene.engine.compiler.identity.nodes.has(item.id)).toBe(true)
      expect(scene.urls.at(-1)).toBe(`artifact://${artifact}`)
      expect(scene.levelOf(item.id)).toEqual([level])
      expect(scene.liftOf(item.id)).toEqual({ primitive: 0.42, standIn: 0.42 })
    }
    // Export and hero captures still get every compiled item at LOD0, at the same height.
    scene.camera.position.set(0, 0.92, 200)
    scene.camera.updateMatrixWorld()
    await scene.settle()
    expect(scene.levelOf(item.id)).toEqual([2])
    let release: (() => void) | undefined
    await act(async () => {
      release = await acquireLod0Lock()
    })
    expect(scene.levelOf(item.id)).toEqual([0])
    expect(scene.liftOf(item.id)).toEqual({ primitive: 0.42, standIn: 0.42 })
    release!()
    await scene.settle()
    expect(scene.levelOf(item.id)).toEqual([2])
  } finally {
    await scene.dispose()
  }
})

test('a compiled item follows its slab: elevation edits, a slab added or removed under it, and an upper storey', async () => {
  const ground = LevelNode.parse({
    id: 'level_ground',
    level: 0,
    height: 3,
    children: ['slab_deck', 'item_on', 'item_off'],
  })
  const upper = LevelNode.parse({
    id: 'level_upper',
    level: 1,
    height: 3,
    children: ['slab_upper', 'item_up', 'item_up_off'],
  })
  const deck = SlabNode.parse({
    id: 'slab_deck',
    parentId: ground.id,
    polygon: square(0, 0),
    elevation: 0.3,
  })
  const upperSlab = SlabNode.parse({
    id: 'slab_upper',
    parentId: upper.id,
    polygon: square(0, 0),
    elevation: 0.15,
  })
  const scene = await slabScene(
    [
      ground,
      upper,
      deck,
      upperSlab,
      lodItem('item_on', ground.id, [0, 0, 0]),
      lodItem('item_off', ground.id, [20, 0, 0]),
      lodItem('item_up', upper.id, [0, 0, 0]),
      lodItem('item_up_off', upper.id, [20, 0, 0]),
    ],
    true,
  )
  const update = async (run: () => void) => {
    await act(async () => run())
    await scene.settle()
  }
  try {
    scene.camera.position.set(0, 2, 12)
    scene.camera.updateMatrixWorld()
    await scene.settle()
    for (const id of ['item_on', 'item_off', 'item_up', 'item_up_off'])
      expect(scene.engine.compiler.identity.nodes.has(id)).toBe(true)
    expect(scene.liftOf('item_on').primitive).toBe(0.3)
    expect(scene.liftOf('item_off').primitive).toBe(0)
    // The upper storey's own slab lifts its item above that storey's base, wherever that is.
    const upperBase = scene.liftOf('item_up_off').primitive
    expect(upperBase).toBeGreaterThan(0)
    expect(scene.liftOf('item_up').primitive).toBeCloseTo(upperBase + 0.15, 10)
    expect(scene.liftOf('item_up').standIn).toBeCloseTo(upperBase + 0.15, 10)

    const beforeLift = scene.invalidations()
    await update(() => useScene.getState().updateNode('slab_deck' as AnyNodeId, { elevation: 0.9 }))
    expect(scene.invalidations()).toBe(beforeLift + 1)
    expect(scene.liftOf('item_on')).toEqual({ primitive: 0.9, standIn: 0.9 })
    expect(scene.liftOf('item_up').primitive).toBeCloseTo(upperBase + 0.15, 10)

    await update(() => useScene.getState().deleteNode('slab_deck' as AnyNodeId))
    expect(scene.liftOf('item_on')).toEqual({ primitive: 0, standIn: 0 })

    await update(() =>
      useScene
        .getState()
        .createNode(
          SlabNode.parse({ id: 'slab_new', polygon: square(20, 0), elevation: 0.6 }),
          ground.id,
        ),
    )
    expect(scene.liftOf('item_off')).toEqual({ primitive: 0.6, standIn: 0.6 })
    expect(scene.liftOf('item_on').primitive).toBe(0)
    expect(useScene.getState().dirtyNodes.has('item_off' as AnyNodeId)).toBe(false)
  } finally {
    await scene.dispose()
  }
})

test('a visual caster swap consumes depth damage, then a document edit requests depth once', async () => {
  const item = lodItem('item_tier_caster', 'level_ground', [0, 0, 0])
  const level = LevelNode.parse({ id: 'level_ground', children: [item.id] })
  const scene = await slabScene([level, item], true)
  try {
    scene.camera.position.set(0, 0.92, 200)
    scene.camera.updateMatrixWorld()
    await scene.settle()
    expect(scene.levelOf(item.id)).toEqual([2])
    const revision = useViewer.getState().geometryRevision
    const invalidations = scene.invalidations()
    scene.camera.position.set(0, 0.92, 4)
    scene.camera.updateMatrixWorld()
    await scene.settle()
    expect(scene.levelOf(item.id)).toEqual([0])
    expect(scene.invalidations()).toBe(invalidations)
    expect(scene.engine.compiler.takeShadowChange()).toBe(false)
    expect(useViewer.getState().geometryRevision).toBe(revision)
    await act(async () => {
      useScene.getState().updateNode(item.id, { position: [1, 0, 0] })
      await scene.engine.documentCompiler!.settle()
    })
    expect(scene.invalidations()).toBe(invalidations + 1)
    expect(readShadowLedger().at(-1)).toMatchObject({ source: 'document', reasons: ['edit'] })
    expect(useViewer.getState().geometryRevision).toBe(revision + 1)
    await scene.settle()
    expect(scene.invalidations()).toBe(invalidations + 1)
  } finally {
    await scene.dispose()
  }
})

test('a small turn hydrates an initially culled caster on the first frame and invalidates once', async () => {
  const item = lodItem('item_missing', 'level_ground', [15, 0, -30])
  item.source!.manifest.lods!.lod2 = { kind: 'cull' }
  const level = LevelNode.parse({ id: 'level_ground', children: [item.id] })
  const scene = await slabScene([level, item], true)
  try {
    expect(scene.levelOf(item.id)).toEqual([])
    const before = scene.invalidations()
    scene.camera.rotation.y = -0.08
    scene.camera.updateMatrixWorld()
    await act(async () => {
      scene.frame()
      await scene.engine.documentCompiler!.settle()
    })
    expect(scene.levelOf(item.id)).toEqual([1])
    expect(scene.invalidations()).toBe(before + 1)
    expect(readShadowLedger().at(-1)).toMatchObject({ source: 'hydration', reasons: ['geometry'] })
    await scene.settle()
    expect(scene.invalidations()).toBe(before + 1)
  } finally {
    await scene.dispose()
  }
})

test('storey visibility and pose changes still request depth during an in-flight tier swap', async () => {
  const item = lodItem('item_storey', 'level_ground', [0, 0, 0])
  const level = LevelNode.parse({ id: 'level_ground', children: [item.id] })
  const scene = await slabScene([level, item], true)
  const source = new Group()
  const previous = sceneRegistry.nodes.get(level.id)
  sceneRegistry.nodes.set(level.id, source)
  const gate = Promise.withResolvers<void>()
  const warm = spyOn(scene.engine, 'prewarmMaterialTextures').mockReturnValue(gate.promise)
  try {
    scene.camera.position.z = 200
    scene.camera.updateMatrixWorld()
    await scene.settle()
    const before = scene.invalidations()
    scene.camera.position.z = 4
    scene.camera.updateMatrixWorld()
    scene.frame()
    await scene.engine.documentCompiler!.flush(Infinity)
    await loaded()
    expect(warm).toHaveBeenCalled()
    expect(scene.engine.documentCompiler!.pendingCount).toBeGreaterThan(0)
    source.visible = false
    scene.frame()
    expect(scene.invalidations()).toBe(before + 1)
    expect(readShadowLedger().at(-1)?.source).toBe('presentation')
    const moves = storeyMoveRevision()
    source.position.y = 2
    scene.frame()
    // The sun is fitted to the building again.
    expect(storeyMoveRevision()).toBe(moves + 1)
    expect(scene.invalidations()).toBe(before + 2)
    expect(readShadowLedger().at(-1)?.source).toBe('storey')
    gate.resolve()
    await scene.settle()
    expect(scene.levelOf(item.id)).toEqual([0])
    expect(scene.invalidations()).toBe(before + 2)
  } finally {
    gate.resolve()
    warm.mockRestore()
    if (previous) sceneRegistry.nodes.set(level.id, previous)
    else sceneRegistry.nodes.delete(level.id)
    await scene.dispose()
  }
})

function atriumPalm(distance: number) {
  const item = lodItem(`item_palm_${distance}`, 'level_ground', [0, 0, -distance])
  const manifest = item.source!.manifest
  const lods = manifest.lods!
  item.asset.name = 'Sahn • Areca palm in gilt urn'
  manifest.bounds = { min: [-0.5, 0, -0.5], max: [0.5, 2.1, 0.5] }
  manifest.triangles = 5648
  lods.lod0 = { ...lods.lod0, storedTriangles: 5648, drawnTriangles: 5648 }
  lods.lod1 = { kind: 'reuse', level: 0 }
  lods.lod2 = {
    kind: 'mesh',
    artifact: hash('d'),
    slotIds: ['cane'],
    cost: { ...lods.lod0, storedTriangles: 48, drawnTriangles: 48 },
  }
  return item
}

test('atrium spawn, half-turn and walk keep the 3, 14 and 28 m palms on their base mesh', async () => {
  const palms = [28, 14, 3].map(atriumPalm)
  const level = LevelNode.parse({ id: 'level_ground', children: palms.map((palm) => palm.id) })
  const scene = await slabScene([level, ...palms])
  try {
    scene.camera.fov = 75
    scene.camera.updateProjectionMatrix()
    for (const [z, yaw] of [
      [6, 0],
      [6, Math.PI],
      [6, 0],
      [5.9, 0],
      [3.5, 0],
      [1, 0],
      [0, 0],
    ] as const) {
      scene.camera.position.set(0, 1.5, z)
      scene.camera.rotation.y = yaw
      scene.camera.updateMatrixWorld()
      await scene.settle()
      expect(palms.map((palm) => scene.levelOf(palm.id))).toEqual([[0], [0], [0]])
    }
    expect(scene.urls).toEqual(Array(3).fill(`artifact://${hash('a')}`))
  } finally {
    await scene.dispose()
  }
})

test('far-spawned boxes upgrade nearest first, with the ninth admitted during a 10 cm step', async () => {
  const palms = [33, 30, 28, 25, 21, 18, 14, 9, 3].map(atriumPalm)
  const chair = lodItem('item_distant', 'level_ground', [0, 0, -60])
  chair.source!.manifest.bounds.max[1] = 2
  const items = [chair, ...palms]
  const level = LevelNode.parse({ id: 'level_ground', children: items.map((item) => item.id) })
  const scene = await slabScene([level, ...items])
  const invalidate = spyOn(scene.engine.documentCompiler!, 'invalidateNode')
  const step = (z: number) =>
    act(async () => {
      scene.camera.position.set(0, 1, z)
      scene.camera.updateMatrixWorld()
      scene.frame()
      await scene.engine.documentCompiler!.settle()
    })
  try {
    for (let i = 0; i < 6; i++) await step(200)
    expect(items.every((item) => scene.levelOf(item.id)[0] === 2)).toBe(true)
    invalidate.mockClear()
    await step(0)
    expect(invalidate.mock.calls.map(([id]) => id)).toEqual(
      palms
        .slice(1)
        .reverse()
        .map((p) => p.id),
    )
    expect(palms.slice(1).every((palm) => scene.levelOf(palm.id)[0] === 0)).toBe(true)
    await step(-0.1)
    expect(scene.levelOf(palms[0]!.id)).toEqual([0])
    expect(scene.levelOf(chair.id)).toEqual([2])
    await step(-0.1)
    expect(scene.levelOf(chair.id)).toEqual([1])
  } finally {
    invalidate.mockRestore()
    await scene.dispose()
  }
})

test('a scan using the last CPU slot yields the next frame to a waiting foreground upgrade', async () => {
  const palm = atriumPalm(3)
  const level = LevelNode.parse({ id: 'level_ground', children: [palm.id] })
  const scene = await slabScene([level, palm])
  try {
    scene.camera.position.z = 200
    scene.camera.updateMatrixWorld()
    await scene.settle()
    expect(scene.levelOf(palm.id)).toEqual([2])
    let credits = 0
    Object.assign(scene.engine, { frameBudget: { tryStart: () => credits-- > 0 } })
    for (const z of [1, 0.9]) {
      credits = 1
      scene.camera.position.z = z
      scene.camera.updateMatrixWorld()
      await act(async () => {
        scene.frame()
        await scene.engine.documentCompiler!.settle()
      })
      expect(scene.levelOf(palm.id)).toEqual([z === 1 ? 2 : 0])
    }
  } finally {
    await scene.dispose()
  }
})

test('a turn fills the closest holes first, breaking equal distances by projected size', async () => {
  const items = [32, 29, 21, 21].map((z, i) => {
    const item = lodItem(`item_hole_${i}`, 'level_ground', [0, 0, z])
    item.source!.manifest.lods!.lod2 = { kind: 'cull' }
    if (i === 3) item.source!.manifest.bounds.max[1] = 2
    return item
  })
  const level = LevelNode.parse({ id: 'level_ground', children: items.map((item) => item.id) })
  const scene = await slabScene([level, ...items])
  const invalidate = spyOn(scene.engine.documentCompiler!, 'invalidateNode')
  try {
    expect(scene.urls).toHaveLength(0)
    scene.camera.rotation.y = Math.PI
    scene.camera.updateMatrixWorld()
    await scene.settle()
    expect(invalidate.mock.calls.map(([id]) => id)).toEqual(items.map((item) => item.id).reverse())
  } finally {
    invalidate.mockRestore()
    await scene.dispose()
  }
})

test('a visible foreground upgrade can start while another swap is prewarming', async () => {
  const first = lodItem('item_first', 'level_ground', [0, 0, -20])
  const second = lodItem('item_second', 'level_ground', [12, 0, -20])
  const level = LevelNode.parse({ id: 'level_ground', children: [first.id, second.id] })
  const scene = await slabScene([level, first, second])
  const gate = Promise.withResolvers<void>()
  const warm = spyOn(scene.engine, 'prewarmMaterialTextures').mockReturnValue(gate.promise)
  try {
    scene.camera.position.z = 200
    scene.camera.updateMatrixWorld()
    await scene.settle()
    scene.camera.position.z = 0
    scene.camera.updateMatrixWorld()
    scene.frame()
    await scene.engine.documentCompiler!.flush(Infinity)
    await loaded()
    expect(warm).toHaveBeenCalledTimes(1)
    scene.camera.rotation.y = -0.12
    scene.camera.updateMatrixWorld()
    scene.frame()
    await scene.engine.documentCompiler!.flush(Infinity)
    await loaded()
    expect(warm).toHaveBeenCalledTimes(2)
    expect(scene.levelOf(second.id)).toEqual([2])
    gate.resolve()
    await scene.settle()
    expect(scene.levelOf(first.id)).toEqual([1])
    expect(scene.levelOf(second.id)).toEqual([1])
  } finally {
    gate.resolve()
    warm.mockRestore()
    await scene.dispose()
  }
})

test('continuous navigation defers distant sub-waypoint demotions, drains at rest, and honors capture', async () => {
  const item = lodItem('item_navigation', 'level_ground', [0, 0, 0])
  const level = LevelNode.parse({ id: 'level_ground', children: [item.id] })
  const scene = await slabScene([level, item], true)
  try {
    // Start at LOD1, then cross the 16 px demotion boundary beyond the foreground.
    scene.camera.position.z = 40
    scene.camera.updateMatrixWorld()
    await scene.settle()
    scene.camera.position.z = 66.5
    scene.camera.updateMatrixWorld()
    await scene.settle()
    expect(scene.levelOf(item.id)).toEqual([1])
    const requests = scene.invalidations()
    const loads = scene.urls.length
    for (let frame = 1; frame <= 24; frame++) {
      scene.camera.position.z = 66.5 + frame / 10
      scene.camera.updateMatrixWorld()
      scene.frame()
      expect(scene.engine.documentCompiler!.pendingCount).toBe(0)
    }
    expect(scene.urls).toHaveLength(loads)
    await scene.settle()
    expect(scene.levelOf(item.id)).toEqual([2])
    expect(scene.invalidations()).toBe(requests)
    scene.camera.position.z = 68
    scene.camera.updateMatrixWorld()
    scene.frame()
    expect(scene.engine.documentCompiler!.pendingCount).toBe(0)
    const release = await acquireLod0Lock()
    try {
      expect(scene.levelOf(item.id)).toEqual([0])
    } finally {
      release()
    }
  } finally {
    await scene.dispose()
  }
})

test('interactive LOD tier swaps share a bounded budget without bumping geometryRevision, layoutRevision, or invalidating shadows, while lod0Lock promotes all immediately and semantic edits still bump', async () => {
  const previousViewer = useViewer.getState()
  const items = Array.from({ length: 10 }, (_, index) =>
    lodItem(`item_lod_${index}`, 'level_ground', [(index - 4.5) * 0.3, 0, 0]),
  )
  const level = LevelNode.parse({
    id: 'level_ground',
    children: ['slab_deck', ...items.map((item) => item.id)],
  })
  const slab = SlabNode.parse({
    id: 'slab_deck',
    parentId: level.id,
    polygon: square(0, 0, 4),
    elevation: 0,
  })
  const scene = await slabScene([level, slab, ...items])
  const layerIndex = new LayerPassIndex(scene.engine.compiledRoot as unknown as Scene, [
    SCENE_LAYER,
  ])
  const countLevel = (target: 0 | 1 | 2) =>
    items.filter((item) => scene.levelOf(item.id)[0] === target).length
  const stepOneFrame = () =>
    act(async () => {
      scene.frame()
      await scene.engine.documentCompiler!.settle()
    })
  try {
    // Move far away and drain budgeted demotions so every item starts at LOD2.
    scene.camera.position.set(0, 0.92, 200)
    scene.camera.updateMatrixWorld()
    for (let i = 0; i < 6; i++) await stepOneFrame()
    expect(countLevel(2)).toBe(10)

    const revBeforeTier = useViewer.getState().geometryRevision
    const layoutRevBeforeTier = getLayoutRevision()
    const invalidationsBeforeTier = scene.invalidations()

    // The eight visible close-ups nearest the lens win, with capacity left for holes.
    scene.camera.position.set(0, 0.92, 4)
    scene.camera.updateMatrixWorld()
    await stepOneFrame()
    expect(countLevel(0)).toBe(8)
    expect(countLevel(2)).toBe(2)
    expect(scene.levelOf(items[0]!.id)).toEqual([2])
    expect(scene.levelOf(items[9]!.id)).toEqual([2])
    expect(getViewerVisualBudget(scene.engine.renderer).tryAdmit(1, 'missing')).toBe(true)

    await stepOneFrame()
    expect(countLevel(0)).toBe(10)

    // Subsequent frames drain the rest while keeping geometryRevision, layoutRevision, and shadow invalidations flat.
    for (let i = 0; i < 4; i++) await stepOneFrame()
    expect(countLevel(0)).toBe(10)
    expect(useViewer.getState().geometryRevision).toBe(revBeforeTier)
    expect(getLayoutRevision()).toBe(layoutRevBeforeTier)
    expect(scene.invalidations()).toBe(invalidationsBeforeTier)

    // Coarsening gets a separate bounded slice even on a moving frame.
    scene.camera.position.set(0, 0.92, 200)
    scene.camera.updateMatrixWorld()
    await stepOneFrame()
    expect(countLevel(2)).toBe(8)
    expect(getViewerVisualBudget(scene.engine.renderer).tryAdmit(1, 'upgrade')).toBe(true)
    for (let i = 1; i < 6; i++) await stepOneFrame()
    expect(countLevel(2)).toBe(10)

    // Captures / exports taking the LOD0 lock still promote all 10 immediately in one settle.
    let release: (() => void) | undefined
    await act(async () => {
      release = await acquireLod0Lock()
    })
    expect(countLevel(0)).toBe(10)
    release!()
    for (let i = 0; i < 6; i++) await stepOneFrame()
    expect(countLevel(2)).toBe(10)

    // A semantic edit still advances geometryRevision, layoutRevision, and invalidates shadows.
    const revBeforeEdit = useViewer.getState().geometryRevision
    const layoutRevBeforeEdit = getLayoutRevision()
    const invalidationsBeforeEdit = scene.invalidations()
    await act(async () => {
      useScene.getState().updateNode(items[0]!.id, { position: [0.5, 0, 0] })
      await scene.engine.documentCompiler!.settle()
    })
    expect(useViewer.getState().geometryRevision).toBeGreaterThan(revBeforeEdit)
    expect(getLayoutRevision()).toBeGreaterThan(layoutRevBeforeEdit)
    expect(scene.invalidations()).toBeGreaterThan(invalidationsBeforeEdit)
  } finally {
    layerIndex.dispose()
    await scene.dispose()
    useViewer.setState(previousViewer)
  }
})

test('CompilerBridge reserves admission for missing geometry during continuous motion and settles a capture', async () => {
  const previousViewer = useViewer.getState()
  const items = Array.from({ length: 4 }, (_, index) =>
    lodItem(`item_lod_drone_${index}`, 'level_ground', [(index - 1.5) * 0.3, 0, 0]),
  )
  const level = LevelNode.parse({
    id: 'level_ground',
    children: ['slab_deck', ...items.map((item) => item.id)],
  })
  const slab = SlabNode.parse({
    id: 'slab_deck',
    parentId: level.id,
    polygon: square(0, 0, 4),
    elevation: 0,
  })
  const scene = await slabScene([level, slab, ...items])
  const countLevel = (target: 0 | 1 | 2) =>
    items.filter((item) => scene.levelOf(item.id)[0] === target).length
  const stepOneFrame = () =>
    act(async () => {
      scene.frame()
      await scene.engine.documentCompiler!.settle()
    })
  try {
    scene.camera.position.set(0, 0.92, 200)
    scene.camera.updateMatrixWorld()
    for (let i = 0; i < 4; i++) await stepOneFrame()
    expect(countLevel(2)).toBe(4)

    // A changed camera admits one distant upgrade and leaves a slot for missing geometry.
    scene.camera.position.set(0, 0.92, 40)
    scene.camera.updateMatrixWorld()
    await stepOneFrame()
    expect(countLevel(1)).toBe(1)
    const budget = getViewerVisualBudget(scene.engine.renderer)
    expect(budget.tryAdmit(1, 'missing')).toBe(true)

    scene.camera.position.x += 0.01
    scene.camera.updateMatrixWorld()
    await stepOneFrame()
    expect(countLevel(1)).toBe(2)

    let release: (() => void) | undefined
    await act(async () => {
      release = await acquireLod0Lock()
    })
    try {
      expect(countLevel(0)).toBe(4)
    } finally {
      release!()
    }
  } finally {
    await scene.dispose()
    useViewer.setState(previousViewer)
  }
})

test('a finer tier keeps its drawn proxy until residency, and a capture can settle during prewarm', async () => {
  const item = lodItem('item_residency', 'level_ground', [0, 0, 0])
  const level = LevelNode.parse({ id: 'level_ground', children: [item.id] })
  const scene = await slabScene([level, item])
  const gate = Promise.withResolvers<void>()
  const warm = spyOn(scene.engine, 'prewarmMaterialTextures').mockReturnValue(gate.promise)
  const close = async () => {
    await act(async () => {
      scene.camera.position.z = 4
      scene.camera.updateMatrixWorld()
      scene.frame()
      await scene.engine.documentCompiler!.flush(Infinity)
      await Promise.resolve()
    })
    expect(warm).toHaveBeenCalled()
    expect(scene.levelOf(item.id)).toEqual([2])
  }
  const far = async () => {
    scene.camera.position.z = 200
    scene.camera.updateMatrixWorld()
    await scene.settle()
  }
  try {
    await far()
    await close()
    gate.resolve()
    await scene.settle()
    expect(scene.levelOf(item.id)).toEqual([0])
    await far()
    warm.mockReturnValue(new Promise<void>(() => {}))
    await close()
    const release = await acquireLod0Lock(undefined, { camera: scene.camera, height: 2000 })
    try {
      expect(scene.levelOf(item.id)).toEqual([0])
    } finally {
      release()
    }
  } finally {
    gate.resolve()
    warm.mockRestore()
    await scene.dispose()
  }
})

test('the draw census observes camera layers and hidden ancestors without materializing stand-ins', async () => {
  const priorWindow = globalThis.window
  if (!priorWindow) Object.defineProperty(globalThis, 'window', { configurable: true, value: {} })
  const renderer = await create(<PerfMonitor />)
  const scene = renderer.scene.instance
  const camera = getRootState(scene)!.camera
  const compiler = new RenderCompiler(new Group())
  const standIn = new CompilerStandIn(compiler, 'item_census', 'item')
  const materialize = spyOn(standIn, 'materialize')
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const visible = new Mesh(geometry, material)
  const filtered = visible.clone()
  const parent = new Group()
  const invisible = new Group()
  invisible.visible = false
  invisible.add(visible.clone())
  filtered.layers.set(12)
  parent.layers.set(12)
  parent.add(visible)
  scene.add(parent, filtered, invisible, standIn)
  const probe = (
    window as unknown as { __pascalPerf: { drawComposition(): { otherVisibleMeshes: number } } }
  ).__pascalPerf
  try {
    camera.layers.set(0)
    expect(probe.drawComposition().otherVisibleMeshes).toBe(1)
    camera.layers.enable(12)
    expect(probe.drawComposition().otherVisibleMeshes).toBe(2)
    expect(materialize).not.toHaveBeenCalled()
  } finally {
    scene.remove(parent, filtered, invisible, standIn)
    materialize.mockRestore()
    await renderer.unmount()
    if (!priorWindow) Reflect.deleteProperty(globalThis, 'window')
    geometry.dispose()
    material.dispose()
  }
})

test('camera jitter leaves the settled tier scan idle while cumulative motion, lens and capture changes wake it', async () => {
  const { viewerRenderResources } = await import('./compiler-bridge')
  const level = LevelNode.parse({ id: 'level_jitter', children: ['item_jitter'] })
  const scene = await slabScene([level, lodItem('item_jitter', level.id, [0, 0, 0])])
  const starts = spyOn(scene.engine.compiler.storeys, 'get')
  const step = () =>
    act(async () => {
      scene.camera.updateMatrixWorld()
      scene.frame()
      await scene.engine.documentCompiler!.settle()
    })
  try {
    scene.camera.position.z = 200
    await step()
    await step()
    expect(scene.levelOf('item_jitter')).toEqual([2])
    starts.mockClear()
    for (let i = 0; i < 8; i++) {
      scene.camera.position.x += 0.005
      scene.camera.rotation.y += 0.00025
      await step()
    }
    expect(starts).not.toHaveBeenCalled()
    scene.camera.position.x += 0.02
    await step()
    expect(starts).toHaveBeenCalled()
    starts.mockClear()
    scene.camera.rotation.y += 0.01
    await step()
    expect(starts).toHaveBeenCalled()
    starts.mockClear()
    scene.camera.zoom = 5
    scene.camera.updateProjectionMatrix()
    await step()
    expect(starts).toHaveBeenCalled()
    emitter.emit('camera-controls:capture-session', { owner: 'compiler-tier', active: true })
    expect(viewerRenderResources.captureActive()).toBe(true)
    await step()
    expect(scene.levelOf('item_jitter')).toEqual([0])
    emitter.emit('camera-controls:capture-session', { owner: 'compiler-tier', active: false })
    expect(viewerRenderResources.captureActive()).toBe(false)
    await step()
    expect(scene.levelOf('item_jitter')).toEqual([1])
  } finally {
    emitter.emit('camera-controls:capture-session', { owner: 'compiler-tier', active: false })
    starts.mockRestore()
    await scene.dispose()
  }
})

test('published compiled nodes clear dirty per batch without waiting for unrelated pending assets', async () => {
  const fastItem = lodItem('item_fast_batch', 'level_ground', [2, 0, 0])
  const slowItem = lodItem('item_pending_other', 'level_ground', [20, 0, 0])
  const level = LevelNode.parse({ id: 'level_ground', children: [fastItem.id, slowItem.id] })
  const scene = await slabScene([level, fastItem, slowItem], true)
  try {
    await scene.settle()
    const compiler = scene.engine.documentCompiler as unknown as {
      loading: boolean
      inFlight: Map<AnyNodeId, { tickets: Set<object>; rows: boolean }>
      flush: (ms?: number) => Promise<void>
      pendingCount: number
      isPending: (id: AnyNodeId) => boolean
    }
    // Hold slowItem inFlight while loading-mode publishes fastItem independently.
    await act(async () => {
      useScene.getState().updateNode(fastItem.id, { position: [5, 0, 0] })
      compiler.loading = true
      compiler.inFlight.set(slowItem.id, { tickets: new Set([{}]), rows: false })
      useScene.getState().markDirty(slowItem.id)
      await compiler.flush(Infinity)
      await Promise.resolve()
      await Promise.resolve()
      await compiler.flush(Infinity)
    })
    expect(compiler.pendingCount).toBeGreaterThan(0)
    expect(compiler.isPending(fastItem.id)).toBe(false)
    expect(useScene.getState().dirtyNodes.has(fastItem.id)).toBe(false)
    expect(useScene.getState().dirtyNodes.has(slowItem.id)).toBe(true)
    compiler.inFlight.delete(slowItem.id)
  } finally {
    await scene.dispose()
  }
})

test('what the compiler publishes, or still has to, costs the static scene nothing', async () => {
  const item = lodItem('item_static', 'level_ground', [2, 0, 0])
  const slab = SlabNode.parse({ id: 'slab_deck', parentId: 'level_ground', polygon: square(20, 0) })
  const level = LevelNode.parse({ id: 'level_ground', children: [item.id, slab.id] })
  const scene = await slabScene([level, slab, item], true)
  try {
    useScene.getState().clearDirty(slab.id)
    const legacy = getLegacyGeometryRevision()
    const { geometryRevision } = useViewer.getState()
    await act(async () => {
      useScene.getState().updateNode(item.id, { position: [5, 0, 0] })
      useScene.getState().markDirty(item.id)
      const guard = readSceneGuard(scene.engine)
      expect([guard.hasDirtyNodes, guard.hasGlobalLiveEdit, guard.liveLevelIds!.size]).toEqual([
        false,
        false,
        0,
      ])
      await scene.engine.documentCompiler!.settle()
    })
    expect(useViewer.getState().geometryRevision).toBeGreaterThan(geometryRevision)
    expect(getLegacyGeometryRevision()).toBe(legacy)

    // A slab nothing here compiles is for a mounted system to rebuild.
    useScene.getState().markDirty(slab.id)
    expect(readSceneGuard(scene.engine).hasDirtyNodes).toBe(true)
  } finally {
    await scene.dispose()
  }
})

test('multi-batch visual-LOD hydration coalesces shadow invalidation and geometryRevision until drain completes', async () => {
  const items = Array.from({ length: 5 }, (_, index) => {
    const item = lodItem(`item_coalesce_${index}`, 'level_ground', [15 + index * 0.5, 0, -30])
    const uniqueHash = String(index).repeat(64)
    item.source!.manifest.lods!.lod1 = {
      kind: 'mesh',
      artifact: uniqueHash,
      slotIds: ['body'],
      cost: {
        storedTriangles: 200,
        drawnTriangles: 200,
        storedBytes: 1000,
        geometryBytes: 800,
        drawGroups: 1,
      },
    }
    item.source!.manifest.lods!.lod2 = { kind: 'cull' }
    return item
  })
  const level = LevelNode.parse({ id: 'level_ground', children: items.map((item) => item.id) })
  const scene = await slabScene([level, ...items], true)
  try {
    expect(items.every((item) => scene.levelOf(item.id).length === 0)).toBe(true)
    const beforeInvalidations = scene.invalidations()
    const beforeGeoRev = useViewer.getState().geometryRevision

    // Turn camera to reveal all 5 distinct cold hashes; moving frame caps cold missing admissions to 2.
    scene.camera.rotation.y = -0.35
    scene.camera.updateMatrixWorld()

    await act(async () => {
      scene.frame()
      await scene.engine.documentCompiler!.settle()
    })
    // First 2 hydrated, 3 still queued in missing -> deferred (0 intermediate invalidations/bumps).
    expect(items.filter((item) => scene.levelOf(item.id).length > 0)).toHaveLength(2)
    expect(scene.invalidations()).toBe(beforeInvalidations)
    expect(useViewer.getState().geometryRevision).toBe(beforeGeoRev)

    await act(async () => {
      scene.frame()
      await scene.engine.documentCompiler!.settle()
    })
    // Stationary frame admits the remaining 3 -> single coalesced hydration shadow invalidation + geometryRevision bump.
    expect(items.every((item) => scene.levelOf(item.id).length > 0)).toBe(true)
    expect(scene.invalidations()).toBe(beforeInvalidations + 1)
    expect(useViewer.getState().geometryRevision).toBe(beforeGeoRev + 1)
    expect(readShadowLedger().at(-1)).toMatchObject({ source: 'hydration', reasons: ['geometry'] })
  } finally {
    await scene.dispose()
  }
})

test('resident tier swap does not flush deferred missing-caster damage prematurely and settleCompiledFrames flushes immediately', async () => {
  const resItem = lodItem('item_res_swap', 'level_ground', [5, 0, -12])
  const missingItems = Array.from({ length: 5 }, (_, index) => {
    const item = lodItem(`item_def_${index}`, 'level_ground', [28 + index * 0.4, 0, -35])
    item.source!.manifest.lods!.lod1 = {
      kind: 'mesh',
      artifact: hash(String(index)),
      slotIds: ['body'],
      cost: {
        storedTriangles: 200,
        drawnTriangles: 200,
        storedBytes: 1000,
        geometryBytes: 800,
        drawGroups: 1,
      },
    }
    item.source!.manifest.lods!.lod2 = { kind: 'cull' }
    return item
  })
  const level = LevelNode.parse({
    id: 'level_ground',
    children: [resItem.id, ...missingItems.map((item) => item.id)],
  })
  const scene = await slabScene([level, resItem, ...missingItems], true)
  const itemDef = nodeRegistry.get('item')!
  const originalLoad = itemDef.compiledAsset!.load.bind(itemDef.compiledAsset)
  const blockedLoad = Promise.withResolvers<Awaited<ReturnType<typeof originalLoad>>>()
  const holdHashes = new Set<string>()
  const loadSpy = spyOn(itemDef.compiledAsset!, 'load').mockImplementation((node, ctx) => {
    if ([...holdHashes].some((artifact) => node.asset.src.includes(artifact))) {
      return blockedLoad.promise
    }
    return originalLoad(node, ctx)
  })
  try {
    // resItem starts at LOD0 ('a' at d=13m); step to z=15 (d=27.5m) to warm LOD1 ('b') while missingItems stay outside frustum.
    expect(scene.levelOf(resItem.id)).toEqual([0])
    scene.camera.position.set(0, 0, 15)
    scene.camera.updateMatrixWorld()
    await scene.settle()
    expect(scene.levelOf(resItem.id)).toEqual([1])

    const beforeInvalidations = scene.invalidations()
    const beforeGeoRev = useViewer.getState().geometryRevision

    // Reveal the 5 far missing items while moving camera slightly: 2 missing admit, 3 remain queued.
    scene.camera.rotation.y = -0.7
    scene.camera.position.set(0, 0, 0)
    scene.camera.updateMatrixWorld()
    await act(async () => {
      scene.frame()
      await scene.engine.documentCompiler!.settle()
    })
    expect(missingItems.filter((item) => scene.levelOf(item.id).length > 0)).toHaveLength(2)
    expect(scene.invalidations()).toBe(beforeInvalidations)
    expect(useViewer.getState().geometryRevision).toBe(beforeGeoRev)

    // Hold all remaining missing artifacts so resItem finishes its resident upgrade while missing drain stays pending.
    for (const item of missingItems) {
      if (scene.levelOf(item.id).length === 0) {
        holdHashes.add(item.source!.manifest.lods!.lod1!.artifact)
      }
    }
    scene.camera.position.set(2, 0, -4)
    scene.camera.updateMatrixWorld()
    await act(async () => {
      scene.frame()
      await scene.engine.documentCompiler!.flush(Infinity)
      await Promise.resolve()
      await Promise.resolve()
      await scene.engine.documentCompiler!.flush(Infinity)
    })
    expect(scene.levelOf(resItem.id)).toEqual([0])
    // Resident swap must NOT prematurely flush earlier deferred missing-caster damage.
    expect(scene.invalidations()).toBe(beforeInvalidations)
    expect(useViewer.getState().geometryRevision).toBe(beforeGeoRev)

    // Settling compiled frames releases the held loads and flushes deferred hydration immediately.
    holdHashes.clear()
    blockedLoad.resolve(null)
    await act(async () => {
      await settleCompiledFrames()
    })
    expect(scene.invalidations()).toBe(beforeInvalidations + 1)
    expect(useViewer.getState().geometryRevision).toBe(beforeGeoRev + 1)
  } finally {
    blockedLoad.resolve(null)
    loadSpy.mockRestore()
    await scene.dispose()
  }
})

/** An item whose own model is large enough to be worth a silhouette first. */
function heavyItem(id: string, position: [number, number, number], letters = 'abd') {
  const item = lodItem(id, 'level_ground', position)
  const lods = item.source!.manifest.lods!
  const [base, mid, far] = [...letters].map((letter) => (id.slice(-1) + letter).repeat(32)) as [
    string,
    string,
    string,
  ]
  item.source!.artifact = base
  lods.lod0 = { ...lods.lod0, storedBytes: 900_000, drawnTriangles: 1200 }
  lods.lod1 = { ...lods.lod1, artifact: mid } as typeof lods.lod1
  lods.lod2 = { ...lods.lod2, artifact: far } as typeof lods.lod2
  return { item, urls: [base, mid, far].map((artifact) => `artifact://${artifact}`) }
}

test('a cold scene draws its middle meshes first, largest on screen first, then refines them', async () => {
  const small = heavyItem('item_1', [0, 0, -14])
  const near = heavyItem('item_2', [0, 0, -4])
  const behind = heavyItem('item_3', [0, 0, 12])
  const items = [behind, small, near]
  const level = LevelNode.parse({
    id: 'level_ground',
    children: items.map(({ item }) => item.id),
  })
  const scene = await slabScene([level, ...items.map(({ item }) => item)])
  try {
    await scene.settle()
    await scene.settle()
    const order = [near, small, behind]
    expect(scene.urls.slice(0, 3)).toEqual(order.map(({ urls }) => urls[1]!))
    expect(scene.urls.slice(3, 5)).toEqual([near.urls[0]!, small.urls[0]!])
    for (const { item } of order) expect(scene.levelOf(item.id)).toEqual([0])
  } finally {
    await scene.dispose()
  }
})

test('a far mesh never stands tall: the way back in, or a look back, meets the middle one', async () => {
  const near = heavyItem('item_5', [0, 0, 0])
  const large = heavyItem('item_6', [0, 0, 300])
  large.item.source!.manifest.bounds = { min: [-5, 0, -5], max: [5, 10, 5] }
  const level = LevelNode.parse({ id: 'level_ground', children: [near.item.id, large.item.id] })
  const scene = await slabScene([level, near.item, large.item])
  const place = async (z: number) => {
    scene.camera.position.z = z
    scene.camera.updateMatrixWorld()
    for (let i = 0; i < 3; i++) await scene.settle()
  }
  try {
    await place(200)
    // Behind the eye it is 100 m away: it waits as its middle mesh.
    expect(scene.levelOf(large.item.id)).toEqual([1])
    expect(scene.levelOf(near.item.id)).toEqual([2])
    scene.urls.length = 0
    await place(4)
    expect(scene.urls.filter((url) => near.urls.includes(url))).toEqual([
      near.urls[1]!,
      near.urls[0]!,
    ])
    expect(scene.levelOf(near.item.id)).toEqual([0])
  } finally {
    await scene.dispose()
  }
})

test('a capture never waits on a silhouette: an empty place loads its full model', async () => {
  const { item, urls } = heavyItem('item_4', [0, 0, -200])
  item.source!.manifest.lods!.lod2 = { kind: 'cull' }
  item.source!.manifest.lods!.lod1 = {
    ...lodItem('item_x', 'level_ground', [0, 0, 0]).source!.manifest.lods!.lod1,
  }
  const level = LevelNode.parse({ id: 'level_ground', children: [item.id] })
  const scene = await slabScene([level, item])
  try {
    expect(scene.urls).toEqual([])
    let release!: () => void
    await act(async () => {
      release = await acquireLod0Lock()
    })
    expect(scene.urls).toEqual([urls[0]!])
    expect(scene.levelOf(item.id)).toEqual([0])
    release()
  } finally {
    await scene.dispose()
  }
})

test('holes in view keep loading while earlier ones are still in flight', async () => {
  const items = Array.from({ length: 9 }, (_, i) => {
    const item = lodItem(`item_wave_${i}`, 'level_ground', [i - 4, 0, 50])
    const lods = item.source!.manifest.lods!
    item.source!.manifest.bounds.max[1] = 2
    lods.lod1 = { ...lods.lod1, artifact: hash(String(i)) } as typeof lods.lod1
    lods.lod2 = { kind: 'cull' }
    return item
  })
  const level = LevelNode.parse({ id: 'level_ground', children: items.map((item) => item.id) })
  const scene = await slabScene([level, ...items])
  const gate = Promise.withResolvers<null>()
  const asked: string[] = []
  const load = spyOn(nodeRegistry.get('item')!.compiledAsset!, 'load').mockImplementation(
    (node) => {
      asked.push(node.id)
      return gate.promise
    },
  )
  try {
    scene.camera.rotation.y = Math.PI
    scene.camera.updateMatrixWorld()
    await act(async () => {
      for (let i = 0; i < 6; i++) {
        scene.frame()
        void scene.engine.documentCompiler!.flush(Infinity)
        await Promise.resolve()
      }
    })
    // They are 50 m away, past the foreground radius, and nothing has landed yet.
    expect(new Set(asked).size).toBe(9)
  } finally {
    load.mockRestore()
    gate.resolve(null)
    await scene.dispose()
  }
})
