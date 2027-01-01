import { afterEach, expect, spyOn, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  type AnyNode,
  analyzePortConnectivity,
  carriedPlace,
  createSceneApi,
  type DownspoutNode,
  discoverPlugins,
  downspoutMount,
  emitter,
  GutterNode,
  type LevelNode,
  nodeRegistry,
  onRegistryChange,
  PipeSegmentNode,
  RoofSegmentNode,
  SlabNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { buildLevelDuplicateCreateOps } from '@pascal-app/core/building'
import { ELEMENT_ACTIVATIONS, isGeneralElement } from '@pascal-app/core/schema'
import {
  DrawingFamilyTool,
  formatMeasurement,
  useDrawingFamilyPreview,
  useEditor,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { act, create } from '@react-three/test-renderer'
import { build } from 'esbuild'
import { createElement } from 'react'
import { OrthographicCamera } from 'three'
import { dependencies } from '../package.json'
import './bootstrap'

/**
 * The plugins this app ships from other repositories, on a scene of today: beside each node built
 * by its own kind stands one of the same class that has no shape of its own (no polygon, start or
 * path), as an import or an agent makes them. Patched where they broke on it (`patches/`).
 */
const source = (plugin: string, file: string) =>
  import(
    pathToFileURL(join(dirname(fileURLToPath(import.meta.resolve(plugin))), file)).href
  ) as Promise<Record<string, any>>

const level = 'level_a'
const at = (x: number, z: number, size: number): [number, number][] => [
  [x, z],
  [x + size, z],
  [x + size, z + size],
  [x, z + size],
]
const slab = SlabNode.parse({ id: 'slab_own', parentId: level, polygon: at(-10, -10, 20) })
const wall = WallNode.parse({ id: 'wall_own', parentId: level, start: [0, 0], end: [10, 0] })
const pipe = PipeSegmentNode.parse({
  id: 'pipe-segment_own',
  parentId: level,
  path: [
    [1, 0.5, 5],
    [6, 0.5, 5],
  ],
  diameter: 0.0508,
  system: 'waste',
})
const classes = [...new Set(Object.values(ELEMENT_ACTIVATIONS).map((kind) => kind.bimClass))]
const general = classes.map((bimClass) => ({
  id: `element_${bimClass.replaceAll('-', '_')}`,
  type: 'element',
  object: 'node',
  bimClass,
  parentId: level,
  containedIn: level,
  position: [2, 0, 2],
  visible: true,
  metadata: {},
  shapeSource: { kind: 'none' },
}))

type Nodes = Record<string, AnyNode>
type Added = { id: string }[]
/** Opens the house with what a test adds to it, and with or without the nodes that have no shape. */
function open(more: Added = [], shapeless = true) {
  const on = [slab, wall, pipe, ...(shapeless ? general : []), ...more]
  const site = { id: 'site_a', type: 'site', parentId: null, children: ['building_a'] }
  const building = { id: 'building_a', type: 'building', parentId: 'site_a', children: [level] }
  const floor = { id: level, type: 'level', parentId: 'building_a', level: 0 }
  const nodes = [site, building, { ...floor, children: on.map((node) => node.id) }, ...on]
  useScene
    .getState()
    .setScene(
      structuredClone(Object.fromEntries(nodes.map((node) => [node.id, node]))) as never,
      ['site_a'] as never,
    )
  return useScene.getState().nodes as Nodes
}
const made = (nodes: Nodes, type: string) => nodes[`element_${type.replaceAll('-', '_')}`]!

/** What a plugin makes of the house alone, which has to be the same with the other nodes in it. */
function unmoved<T>(make: (nodes: Nodes) => T, more?: Added) {
  const alone = make(open(more, false))
  expect(make(open(more))).toEqual(alone)
  return alone
}
/** The shipped plugins, once the app's own start has registered them: it does so after finding them. */
async function plugins() {
  // Another test file can reload the app's start in this process, which lists every plugin again.
  const shipped = [
    ...new Map((await discoverPlugins()).map((plugin) => [plugin.id, plugin])).values(),
  ]
  const kinds = shipped.flatMap((plugin) => (plugin.nodes ?? []) as { kind: string }[])
  await new Promise<void>((resolve) => {
    const check = () => {
      if (!kinds.every(({ kind }) => nodeRegistry.has(kind))) return
      stop()
      resolve()
    }
    const stop = onRegistryChange(check)
    check()
  })
  return shipped
}

afterEach(() => useScene.getState().unloadScene?.())

test('the runtime exports every name imported by the shipped plugins, including lazy tools', async () => {
  const entryPoints = Object.entries(dependencies)
    .filter(([, version]) => version.startsWith('github:'))
    .map(([name]) => fileURLToPath(import.meta.resolve(name)))
  expect(entryPoints).toHaveLength((await plugins()).length)
  // Let the bundler follow lazy imports and discard types. Link against the names the app
  // actually loaded, without bundling a second copy of the editor.
  await build({
    entryPoints,
    bundle: true,
    write: false,
    outdir: 'out',
    external: ['*.jpg', '*.webp'],
    format: 'esm',
    packages: 'external',
    plugins: [
      {
        name: 'runtime-exports',
        setup(builder) {
          builder.onResolve(
            { filter: /^@pascal-app\/(core|viewer|editor|nodes)(\/|$)/ },
            ({ path }) => ({ path, namespace: 'runtime' }),
          )
          builder.onLoad({ filter: /.*/, namespace: 'runtime' }, async ({ path }) => {
            const names = Object.keys(await import(path))
            return {
              contents: `const value = 0; export { ${names.map((name) => `value as ${name}`).join(',')} }`,
            }
          })
        },
      },
    ],
  })
})

test('a class has nodes of two makes in the scene', () => {
  const nodes = open()
  for (const type of ['slab', 'wall', 'pipe-segment', 'stair', 'door', 'window', 'column'])
    expect([type, made(nodes, type).type, isGeneralElement(made(nodes, type))]).toEqual([
      type,
      type,
      true,
    ])
})

test('each shipped plugin loads and registers its kinds', async () => {
  const shipped = await plugins()
  expect(shipped.map((plugin) => plugin.id)).toEqual(
    expect.arrayContaining([
      'pascal:bath-space',
      'pascal:environment',
      'pascal:landscape',
      'pascal:pool',
      'pascal:streetscape',
      'webxr:core',
    ]),
  )
  for (const plugin of shipped)
    for (const kind of plugin.nodes ?? [])
      expect(nodeRegistry.get((kind as { kind: string }).kind)).toBeDefined()
})

test('plugin invalidation agrees with plain snapshots without walking unrelated nodes', async () => {
  await plugins()
  const signs = await source('@pascal-app/plugin-streetscape', 'road-sign-scene-normalization.ts')
  const pools = await source('@pascal-app/plugin-pool', 'editor/opening-system.tsx')
  const ground = await source('@pascal-app/plugin-environment', 'ground-cover/obstacle-adapter.ts')
  const terrain = await source('@pascal-app/plugin-landscape', 'pond/terrain-input.ts')
  const changes = (next: Nodes, prev: Nodes) => [
    signs.planRoadSignNormalization(next, prev),
    pools.collectPoolSyncChanges(next, prev),
    ground.changedGrassObstacleSiteIds(next, prev),
    terrain.pondTerrainInputKey(next),
  ]
  open([], false)
  const read = () => useScene.document.retainedView().nodes as Nodes
  let before = read()
  const compare = () => {
    const after = read()
    expect(after).not.toBe(before)
    const count = useScene.document.diagnostics.nodeEnumerations
    const indexed = changes(after, before)
    expect(useScene.document.diagnostics.nodeEnumerations).toBe(count)
    expect(indexed).toEqual(changes({ ...after }, { ...before }))
    before = after
  }
  const extra = ['wall_z', 'wall_a'].map((id, index) =>
    WallNode.parse({ id, parentId: level, start: [0, index + 1], end: [10, index + 1] }),
  )
  useScene.getState().createNodes(extra.map((node) => ({ node, parentId: wall.parentId! })))
  compare()
  useScene.getState().updateNode(wall.id, { name: 'Renamed' })
  compare()
  useScene.getState().deleteNode(extra[0]!.id)
  compare()
  useScene.temporal.getState().undo()
  compare()
  expect(read()[extra[0]!.id]).toBeDefined()
})

test('a tree and a walkway are copied with their group; a pool is named and stays out, and what was there stays', async () => {
  await plugins()
  const { TreeNode } = await source('@pascal-app/plugin-trees', 'schema.ts')
  const { PoolNode } = await source('@pascal-app/plugin-pool', 'core/schema.ts')
  const attachments = await source('@pascal-app/plugin-pool', 'design/default-pool-attachments.ts')
  const { PathwayNode } = await source('@pascal-app/plugin-landscape', 'pathways/domain/schema.ts')
  const clipboard = await source('@pascal-app/editor', 'lib/scene-clipboard.ts')
  const { default: useFloorplanMode } = await source(
    '@pascal-app/editor',
    'store/use-floorplan-mode.ts',
  )
  const shared = await source('@pascal-app/editor', 'components/editor/group-transform-shared.ts')
  const tree = TreeNode.parse({ id: 'tree_a', parentId: level, position: [100, 0, 0] })
  const shapes = await source('@pascal-app/plugin-pool', 'design/shapes.ts')
  const size = shapes.DEFAULT_POOL_SHAPE_DIMENSIONS.rectangle
  const pool = PoolNode.parse({
    id: 'pool_a',
    parentId: level,
    ...size,
    polygon: shapes.createPoolShapePolygon('rectangle', size.length, size.width),
  })
  const fittings: AnyNode[] = attachments.createDefaultPoolAttachments(pool)
  expect(fittings).toHaveLength(9)
  const walkway = PathwayNode.parse({
    id: 'pathway_a',
    parentId: level,
    vertices: [
      { id: 'a', point: [30, 0] },
      { id: 'b', point: [40, 0] },
    ],
    edges: [
      {
        id: 'ab',
        from: 'a',
        to: 'b',
        width: 1.2,
        controls: [
          [33, 1],
          [37, 1],
        ],
      },
    ],
  })
  const own = [tree, { ...pool, children: fittings.map(({ id }) => id) }, walkway]
  // The hidden ground the plugin keeps under each pool, and the pool's fittings.
  const openings = await source('@pascal-app/plugin-pool', 'design/opening-sync.ts')
  const sync = await source('@pascal-app/plugin-pool', 'design/sync-pool-fittings.ts')
  const [ground] = openings.syncPoolGroundOpenings(open([...own, ...fittings], false)).create
  const house = open([...own, ...fittings, ground], false)
  const nothing = { create: [], update: [], delete: [] }
  expect(sync.syncAutomaticPoolFittings(house)).toEqual(nothing)
  const group = [wall.id, tree.id, pool.id, walkway.id]
  // Its middle is the tree's and the wall's, and a walkway's where it is drawn.
  const middle = (ids: string[]) => {
    const { minX, maxX } = shared.computeGroupPlanBox(ids, level)
    return (minX + maxX) / 2
  }
  expect(middle(group)).toBe(50)
  expect(middle([wall.id, walkway.id])).toBe(20)
  expect(clipboard.copySelectedNodesToEditorClipboard(group)).toBe(true)
  for (const paste of [
    () => clipboard.pasteEditorClipboardToLevel(level),
    () => clipboard.duplicateNodesToLevel(group, level),
  ]) {
    const { pastedIds, skippedIds } = paste()
    expect(skippedIds).toEqual([])
    // The pool's plugin does not declare how it, its fittings and its ground name each other.
    expect(useFloorplanMode.getState().notice?.message).toBe(
      'Not copied: Swimming pool. Its plugin does not say all it is linked to.',
    )
    const nodes = useScene.getState().nodes as Nodes
    const copies = pastedIds.map((id: string) => nodes[id])
    const copied = group.filter((id) => id !== pool.id)
    expect(copies.map(({ type }: AnyNode) => type)).toEqual(copied.map((id) => house[id]!.type))
    const [, , walkwayCopy] = copies
    expect(sync.syncAutomaticPoolFittings(nodes)).toEqual(nothing)
    expect(carriedPlace(walkwayCopy, ([x, z]) => [x + 1, z + 2]) as object).toEqual({
      vertices: [
        { id: 'a', point: [31, 2] },
        { id: 'b', point: [41, 2] },
      ],
      edges: [
        {
          id: 'ab',
          from: 'a',
          to: 'b',
          width: 1.2,
          controls: [
            [34, 3],
            [38, 3],
          ],
        },
      ],
    })
    for (const { id } of [...own, ...fittings, ground]) expect(nodes[id]).toEqual(house[id]!)
  }
})

test('trees: a tree goes up with a copy of its storey', async () => {
  await plugins()
  const { TreeNode } = await source('@pascal-app/plugin-trees', 'schema.ts')
  const nodes = open([
    TreeNode.parse({ id: 'tree_a', parentId: level, position: [3, 0, 3], height: 5 }),
  ])
  const storey = nodes[level] as LevelNode
  const { createOps, updateOps, newLevelId, skippedNodes } = buildLevelDuplicateCreateOps({
    nodes,
    level: storey,
    levels: [storey],
    preset: 'everything',
  })
  expect(skippedNodes).toEqual([])
  useScene.getState().applyNodeChanges({ create: createOps, update: updateOps })
  const trees = Object.values(useScene.getState().nodes as Nodes).filter(
    (node) => (node.type as string) === 'trees:tree',
  )
  expect(trees).toMatchObject([
    { parentId: level, height: 5 },
    { parentId: newLevelId, height: 5 },
  ])
})

test('environment: grass keeps clear of what stands in it', async () => {
  const { collectGrassObstacleShapes, changedGrassObstacleSiteIds } = await source(
    '@pascal-app/plugin-environment',
    'ground-cover/obstacle-adapter.ts',
  )
  const shapes = unmoved((nodes) => collectGrassObstacleShapes(nodes.site_a, nodes))
  expect([...new Set(shapes.map((shape: { kind: string }) => shape.kind))].sort()).toEqual([
    'capsule',
    'polygon',
  ])
  const nodes = open()
  const { [slab.id]: _, ...without } = nodes
  expect([...changedGrassObstacleSiteIds(nodes, without)]).toEqual(['site_a'])
})

test('pool: opens the slab it lies in and finds its way between the pipes', async () => {
  const { PoolNode } = await source('@pascal-app/plugin-pool', 'core/schema.ts')
  const opening = await source('@pascal-app/plugin-pool', 'design/opening-sync.ts')
  const attachments = await source('@pascal-app/plugin-pool', 'design/default-pool-attachments.ts')
  const shapes = await source('@pascal-app/plugin-pool', 'design/shapes.ts')
  const size = shapes.DEFAULT_POOL_SHAPE_DIMENSIONS.rectangle
  const pool = PoolNode.parse({
    id: 'pool_a',
    parentId: level,
    ...size,
    polygon: shapes.createPoolShapePolygon('rectangle', size.length, size.width),
  })
  const hosted = attachments.createDefaultPoolAttachments(pool)
  const holes = unmoved((nodes) => opening.syncPoolSlabOpenings(nodes), [pool])
  expect(holes.map((update: { id: string }) => update.id)).toEqual([slab.id])
  expect(unmoved((nodes) => opening.syncPoolGroundOpenings(nodes), [pool])).toBeDefined()
  expect(unmoved((nodes) => opening.findPoolHostSlabId(nodes, level, at(-1, -1, 2), 0.1))).toBe(
    slab.id,
  )

  const { planValveInsertion } = await source(
    '@pascal-app/plugin-pool',
    'valve/design/inline-insertion.ts',
  )
  // A valve put into the pipe can be taken out again.
  const { PoolValveNode } = await source('@pascal-app/plugin-pool', 'valve/core/schema.ts')
  const removal = await source('@pascal-app/plugin-pool', 'core/insertion-removal.ts')
  const cut = planValveInsertion(pipe, 0, [3, 0.5, 5], PoolValveNode.parse({}))!
  expect(cut.valve.diameter).toBe(pipe.diameter)
  const valve = removal.recordPipeInsertion(cut.valve, pipe, cut.update.data, cut.tail)
  const taken = unmoved(
    (nodes) =>
      removal.assessInsertionRemoval(valve, {
        ...nodes,
        [pipe.id]: { ...nodes[pipe.id], ...cut.update.data },
      }),
    [cut.tail, valve],
  )
  expect(taken.remove).toEqual([cut.tail.id])

  const { commitPoolPipes, preparePoolPipes } = await source(
    '@pascal-app/plugin-pool',
    'editor/pool-pipe-plan.ts',
  )
  const { DEFAULT_POOL_PIPE_OPTIONS } = await source(
    '@pascal-app/plugin-pool',
    'design/pool-pipe-layout.ts',
  )
  const run = (nodes: Nodes) => {
    const plan = preparePoolPipes(
      pool.id,
      { ...DEFAULT_POOL_PIPE_OPTIONS, circuit: 'inlets' },
      nodes,
    )
    return plan.pipes.map((each: { path: unknown }) => each.path)
  }
  const laid = unmoved(run, [pool, ...hosted]).length
  expect(laid).toBeGreaterThan(0)
  const before = Object.keys(open([pool, ...hosted]))
  commitPoolPipes(preparePoolPipes(pool.id, { ...DEFAULT_POOL_PIPE_OPTIONS, circuit: 'inlets' }))
  const added = Object.values(useScene.getState().nodes).filter((node) => !before.includes(node.id))
  expect(added.filter((node) => node.type === 'pipe-segment')).toHaveLength(laid)
  expect(added.every((node) => node.parentId === level)).toBe(true)
})

const pipeTool = 'landscape:irrigation-run'
const preview = () => useDrawingFamilyPreview.getState().preview
const runs = () => useScene.document.byKind(pipeTool)
const buriedPipe = (y: number, diameter = 0.5) =>
  nodeRegistry.get(pipeTool)!.schema.parse({
    parentId: level,
    diameter,
    path: [
      [-2, y, 0],
      [2, y, 0],
    ],
  })
const head = (x: number, z = 0) =>
  nodeRegistry.get('landscape:irrigation-head')!.schema.parse({
    parentId: level,
    position: [x, 0, z],
  })
const key = (key: string) =>
  act(async () => {
    window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }))
  })
const undo = () => act(async () => useScene.temporal.getState().undo())

async function drawPipe(
  view: '2d' | '3d',
  options: Record<string, unknown>,
  draw: (
    point: (x: number, z: number, click?: boolean, y?: number) => Promise<void>,
    status: () => { pane: string; text: string } | undefined,
  ) => Promise<void>,
  pixels = 100,
) {
  const editor = useEditor.getState(),
    viewer = useViewer.getState()
  const plan = { nodeType: 1, pane: '2d' }
  const canvasHost = { nodeType: 1, pane: '3d' }
  const globals = {
    window: Object.assign(new EventTarget(), { closest: () => null }),
    document: {
      body: { nodeType: 1 },
      querySelector: (selector: string) =>
        selector === '[data-floorplan-scene]' ? { parentElement: { parentElement: plan } } : null,
    },
    cancelAnimationFrame() {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  )
  let status: { pane: string; text: string } | undefined
  type Portal = {
    containerInfo: { pane: string }
    children: { props: { role: string; children: string[] } }
  }
  const html = spyOn(
    Html as unknown as { render: (props: { children: Portal }) => null },
    'render',
  ).mockImplementation(({ children }) => {
    const props = children?.children?.props
    if (props?.role === 'status')
      status = { pane: children.containerInfo.pane, text: props.children.join('') }
    return null
  })
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    Object.assign(globalThis, globals)
    useViewer.getState().setSelection({ levelId: level })
    useViewer.setState({ unit: 'metric', metricNotation: 'meters' })
    useEditor.getState().showView(view)
    useEditor.getState().setToolDefaults(pipeTool, options)
    useEditor.getState().setTool(pipeTool)
    const extent = 500 / pixels
    const camera = new OrthographicCamera(-extent, extent, extent, -extent, 0.1, 100)
    Object.assign(camera, { manual: true })
    camera.position.y = 10
    camera.rotation.x = -Math.PI / 2
    camera.updateMatrixWorld()
    renderer = await create(createElement(DrawingFamilyTool), {
      camera,
      width: 1000,
      height: 1000,
      beforeReturn(canvas) {
        Object.assign(canvas, {
          parentElement: canvasHost,
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 1000 }),
        })
      },
    })
    const point = async (x: number, z: number, click = false, y = 0) => {
      const clientX = 500 + x * pixels,
        clientY = 500 + z * pixels
      await act(async () => {
        if (click) window.dispatchEvent(new Event('pointerdown'))
        emitter.emit(click ? 'grid:click' : 'grid:move', {
          position: [x, y, z],
          localPosition: [x, y, z],
          nativeEvent: { clientX, clientY },
          screenProjection:
            view === '2d'
              ? { pointer: [clientX, clientY], localToScreen: [pixels, 0, 0, pixels, 500, 500] }
              : undefined,
        } as never)
      })
    }
    await draw(point, () => status)
  } finally {
    await renderer?.unmount()
    html.mockRestore()
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    useEditor.setState(editor, true)
    useViewer.setState(viewer, true)
  }
}

test.each(['3d', '2d'] as const)(
  'landscape: draw from a socket, continue to another port and undo each leg in %s',
  async (view) => {
    await plugins()
    const start = head(0),
      end = head(4)
    open([start, end], false)
    await drawPipe(view, { depth: 0.45 }, async (point) => {
      await point(0, 0, true)
      expect(preview()?.points).toEqual([[0, 0, 0]])
      expect(runs()).toHaveLength(0)
      await point(2, 0)
      const first = preview()!.nodes[0]!
      expect(first).toMatchObject({
        startConnection: { nodeId: start.id, portId: 'inlet' },
        path: [
          [0, 0, 0],
          [0, -0.45, 0],
          [2, -0.45, 0],
        ],
      })
      if (view === '2d')
        expect(usePlacementPreview.getState().node).toMatchObject({ parts: [first] })
      await point(2, 0, true)
      expect(runs()).toEqual([first])
      const afterFirst = runs()
      await point(4, 0)
      const second = preview()!.nodes[0]!
      expect(second).toMatchObject({
        startConnection: { nodeId: first.id, portId: 'end' },
        endConnection: { nodeId: end.id, portId: 'inlet' },
      })
      await point(4, 0, true)
      expect(runs()).toMatchObject([
        { endConnection: { nodeId: second.id, portId: 'start' } },
        second,
      ])
      expect(useEditor.getState()).toMatchObject({ mode: 'select', tool: null })
      expect(usePlacementPreview.getState().node).toBeNull()
      await undo()
      expect(runs()).toEqual(afterFirst)
      await undo()
      expect(runs()).toHaveLength(0)
      // Reopening still derives the same port link from the stored socket references.
      open([start, end, ...afterFirst], false)
      const linked = {
        ...first,
        links: [{ port: 'start', target: start.id, targetPort: 'inlet', mode: 'linked' as const }],
      }
      expect(runs()).toEqual([linked])
    })
  },
)

test.each([
  [0, 0.2],
  [0.15, 0.2],
  [2, 0.12],
])('landscape: a branch to (%f, %f) leaves its buried trunk in plan', async (x, z) => {
  await plugins()
  const trunk = buriedPipe(-0.45)
  open([trunk], false)
  const before = runs()
  await drawPipe('2d', { depth: 0.45 }, async (point) => {
    await act(async () => useEditor.getState().setSnappingMode('wall', 'angles'))
    await point(0, 0, true)
    await point(x, z)
    expect(preview()?.guide?.mode).not.toBe('snap')
    expect(preview()?.valid).toBe(true)
    await point(x, z, true)
    expect(runs()).toHaveLength(3)
    expect(useEditor.getState().tool).toBe(pipeTool)
    await undo()
    expect(runs()).toEqual(before)
  })
})

test.each([-0.6, -0.1])('landscape: an end beside a pipe at y=%f stays free in plan', async (y) => {
  await plugins()
  const trunk = buriedPipe(y)
  open([trunk, head(0, 2)], false)
  const before = runs()[0]
  // At this zoom the nearer free end is still 15 px from the pipe.
  await drawPipe(
    '2d',
    {},
    async (point) => {
      await act(async () => useEditor.getState().setSnappingMode('wall', 'angles'))
      await point(0, 0.05)
      expect(preview()?.guide?.mode).not.toBe('snap')
      await point(0, 2, true)
      await point(0, 0.2)
      expect(preview()?.drafts).toEqual([])
      await point(0, 0.05)
      expect(preview()?.guide?.mode).not.toBe('snap')
      expect(preview()?.cursor?.[2]).toBeCloseTo(0.05)
      await point(0, 0.05, true)
      expect(runs()).toHaveLength(2)
      expect(runs()[0]).toEqual(before)
      expect(useEditor.getState().tool).toBe(pipeTool)
    },
    300,
  )
})

test.each([
  [-0.05, 100, '2d'],
  [-0.6, 100, '2d'],
  [-0.6, 50, 'split'],
  [-0.6, 25, '2d'],
] as const)(
  'landscape: the plan catches a pipe at %f m within 12 pixels at %f px/m in %s',
  async (y, pixels, layout) => {
    await plugins()
    open([buriedPipe(y), head(0, 2)], false)
    await drawPipe(
      '2d',
      {},
      async (point) => {
        await act(async () => useEditor.getState().setSnappingMode('wall', 'angles'))
        await act(async () => useEditor.getState().setViewMode(layout))
        await point(0, 13 / pixels)
        expect(preview()?.guide?.mode).not.toBe('snap')
        await point(0, 12 / pixels)
        expect(preview()?.guide).toMatchObject({
          mode: 'snap',
          body: true,
          snap: { x: 500, y: 500 },
        })
        await point(0, 2, true)
        await point(0, 20 / pixels)
        expect(preview()?.drafts).toEqual([])
        await point(0.03, 0.08)
        expect(preview()?.guide).toMatchObject({
          mode: 'snap',
          body: true,
          snap: { x: 500 + 0.03 * pixels, y: 500 },
        })
        expect(preview()?.cursor?.[1]).toBe(y)
        await point(0, 13 / pixels)
        expect(preview()?.guide?.mode).toBe('angle')
        expect(preview()?.cursor?.[2]).toBeCloseTo(13 / pixels)
        await point(0, 11 / pixels, true)
        expect(runs()).toHaveLength(3)
        expect(useEditor.getState().tool).toBeNull()
      },
      pixels,
    )
  },
)

test.each(['2d', '3d'] as const)(
  'landscape: a zero-length click in %s explains the refusal until the next move',
  async (view) => {
    await plugins()
    open([head(0)], false)
    await drawPipe(view, {}, async (point, status) => {
      await point(0, 0, true)
      expect(preview()?.reason).toBeUndefined()
      for (let i = 0; i < 2; i++) {
        await point(0, 0, true)
        expect(preview()?.valid).toBe(false)
        expect(status()?.text).toContain('Enter a pipe length of at least 0.05 m.')
        expect(runs()).toHaveLength(0)
      }
      await point(0, 1)
      expect(preview()?.reason).toBeUndefined()
      await point(0, 1, true)
      expect(runs()).toHaveLength(1)
    })
  },
)

test.each(['2d', '3d'] as const)(
  'landscape: Draw a branch in the split %s pane drops the inspector socket',
  async (view) => {
    await plugins()
    const trunk = buriedPipe(-0.3)
    open([trunk], false)
    await drawPipe(view, { continuation: { nodeId: trunk.id, portId: 'end' } }, async (point) => {
      await act(async () => useEditor.getState().setViewMode('split'))
      expect(preview()?.points).toEqual([[2, -0.3, 0]])
      await point(3, 0)
      await act(async () => {
        const editor = useEditor.getState()
        editor.setToolDefaults(pipeTool, {})
        editor.setMode('build')
        editor.setTool(pipeTool)
      })
      expect(preview()?.points ?? []).toEqual([])
      expect(usePlacementPreview.getState().node).toBeNull()
      await point(0, 0, true)
      expect(preview()?.points).toEqual([[0, -0.3, 0]])
      await point(0, 1, true)
      expect(runs()).toHaveLength(3)
    })
  },
)

test('landscape: free plan ends keep angle and grid snap beside a shallow pipe', async () => {
  await plugins()
  open([buriedPipe(-0.05), head(0, 2)], false)
  await drawPipe(
    '2d',
    {},
    async (point) => {
      await act(async () => useEditor.getState().setSnappingMode('wall', 'angles'))
      await point(0, 2, true)
      await point(0.03, 0.08)
      expect(preview()?.guide?.mode).toBe('angle')
      expect(preview()?.cursor?.[0]).toBeCloseTo(0)
      expect(preview()?.cursor?.[2]).toBeCloseTo(0.08)
      await act(async () => {
        useEditor.getState().setGridSnapStep(0.5)
        useEditor.getState().setSnappingMode('wall', 'grid')
      })
      await point(0.03, 0.35)
      expect(preview()?.cursor?.[2]).toBeCloseTo(0.5)
    },
    200,
  )
})

test.each([-0.05, -0.45])(
  'landscape: a plan branch snaps along the grid at its start depth of %f m',
  async (y) => {
    await plugins()
    open([buriedPipe(y)], false)
    await drawPipe('2d', { depth: -y }, async (point) => {
      await act(async () => {
        useEditor.getState().setGridSnapStep(0.5)
        useEditor.getState().setSnappingMode('wall', 'grid')
      })
      await point(0, 0, true)
      await point(0.03, 0.08)
      expect(preview()?.guide?.mode).not.toBe('snap')
      expect(preview()?.cursor).toEqual([0, y, 0])
      await point(0.03, 0.35)
      expect(preview()?.cursor?.[0]).toBeCloseTo(0)
      expect(preview()?.cursor?.[2]).toBeCloseTo(0.5)
      await act(async () => useEditor.getState().setSnappingMode('wall', 'angles'))
      await point(0.03, 0.08)
      expect(preview()?.guide?.mode).toBe('angle')
      expect(preview()?.cursor?.[0]).toBeCloseTo(0.022, 3)
      expect(preview()?.cursor?.[2]).toBeCloseTo(0.082, 3)
      await point(0, 0.08, true)
      expect(runs()).toHaveLength(3)
    })
  },
)

test('landscape: a short end outside the plan snap radius shows the refusal at the pointer', async () => {
  await plugins()
  open([buriedPipe(-0.05), head(0, 0.06)], false)
  await drawPipe(
    '2d',
    {},
    async (point) => {
      await act(async () => useEditor.getState().setSnappingMode('wall', 'angles'))
      await point(0, 0.06, true)
      await point(0, 0.04)
      expect(preview()?.guide?.body).toBeFalsy()
      expect(preview()?.guide?.mode).toBe('angle')
      expect(preview()?.cursor?.[2]).toBeCloseTo(0.04)
      expect(preview()?.reason).toContain('at least 0.05 m')
    },
    400,
  )
})

test.each([
  [0, 0.08, 100, '3d'],
  [0.1, 0.08, 100, '3d'],
  [0, 0.2, 50, 'split'],
] as const)(
  'landscape: a 3D branch at (%f, %f) distinguishes the pipe from the floor at %f px/m in %s',
  async (x, z, pixels, layout) => {
    await plugins()
    open([buriedPipe(-0.45)], false)
    await drawPipe(
      '3d',
      { depth: 0.45 },
      async (point) => {
        await act(async () => useEditor.getState().setSnappingMode('wall', 'angles'))
        await act(async () => useEditor.getState().setViewMode(layout))
        await point(0, 0, true, -0.45)
        expect(preview()?.points).toEqual([[0, -0.45, 0]])
        await point(x, z, true, -0.45)
        expect(preview()?.guide?.body).toBe(true)
        expect(preview()?.reason).toContain(x ? 'Draw the branch away' : 'at least 0.05 m')
        expect(runs()).toHaveLength(1)
        await point(x, z, true)
        expect(runs()).toHaveLength(3)
      },
      pixels,
    )
  },
)

test('landscape: start a branch on a buried pipe in plan and undo the split with the new pipe', async () => {
  await plugins()
  const trunk = buriedPipe(-0.45)
  open([trunk, head(0, 2)], false)
  const before = runs()
  await drawPipe('2d', { depth: 0.45 }, async (point) => {
    await point(0, 0, true)
    expect(preview()?.points).toEqual([[0, -0.45, 0]])
    await point(0, 2)
    expect(preview()?.valid).toBe(true)
    await point(0, 2, true)
    expect(runs()).toHaveLength(3)
    expect(useScene.document.byKind('landscape:irrigation-fitting')).toHaveLength(1)
    expect(useEditor.getState().tool).toBeNull()
    await undo()
    expect(runs()).toEqual(before)
    expect(useScene.document.byKind('landscape:irrigation-fitting')).toHaveLength(0)
  })
})

test('landscape: ending on a buried pipe in plan puts the fitting at its depth', async () => {
  await plugins()
  // The pointer 5 cm off centre is on a four-inch pipe.
  const trunk = buriedPipe(-0.6, 4)
  open([trunk, head(0, 2)], false)
  const before = runs()
  await drawPipe('2d', { depth: 0.45 }, async (point) => {
    await point(0, 2, true)
    await point(0, 0.05)
    expect(preview()?.valid).toBe(true)
    expect(preview()?.cursor).toEqual([0, -0.6, 0])
    expect(preview()?.guide).toMatchObject({ body: true, mode: 'snap', snap: { x: 500, y: 500 } })
    await point(0, 0.05, true)
    expect(useScene.document.byKind('landscape:irrigation-fitting')).toMatchObject([
      { position: [0, -0.6, 0] },
    ])
    expect(runs()).toHaveLength(3)
    expect(useEditor.getState().tool).toBeNull()
    await undo()
    expect(runs()).toEqual(before)
  })
})

test.each(['2d', '3d'] as const)(
  'landscape: the inspector can redirect an armed pipe in %s',
  async (view) => {
    await plugins()
    const trunk = buriedPipe(-0.45)
    open([trunk], false)
    await drawPipe(view, {}, async (point) => {
      // Search objects selects without leaving Build. The inspector arms the same tool again.
      await act(async () => useViewer.getState().setSelection({ selectedIds: [trunk.id] }))
      const choose = (portId: string) =>
        act(async () => {
          const editor = useEditor.getState()
          editor.setToolDefaults(pipeTool, { continuation: { nodeId: trunk.id, portId } })
          editor.setMode('build')
          editor.setTool(pipeTool)
        })
      await choose('start')
      expect(preview()?.points).toEqual([[-2, -0.45, 0]])
      await choose('end')
      expect(preview()?.points).toEqual([[2, -0.45, 0]])
      await point(4, 0, true)
      expect(runs()).toHaveLength(2)
      const next = runs().at(-1)!
      expect(preview()?.points).toHaveLength(1)
      expect(useEditor.getState().toolDefaults[pipeTool]?.continuation).toBeUndefined()
      expect(useViewer.getState().selection.selectedIds).toEqual([trunk.id])
      await point(6, 0, true)
      expect(runs().at(-1)).toMatchObject({ startConnection: { nodeId: next.id, portId: 'end' } })
    })
  },
)

test.each(['2d', '3d'] as const)(
  'landscape: pipe instructions appear before moving in %s',
  async (view) => {
    await plugins()
    open([], false)
    await drawPipe(view, {}, async (point, status) => {
      expect(status()).toMatchObject({
        pane: view,
        text: expect.stringContaining('Click a socket'),
      })
      await act(async () => useEditor.getState().setViewMode('split'))
      expect(status()?.pane).toBe('2d')
      await point(1, 1)
      expect(status()?.pane).toBe(view)
    })
  },
)

test('landscape: connecting a pipe keeps an object selected while drawing', async () => {
  await plugins()
  const start = head(0)
  open([start, head(4)], false)
  await drawPipe('2d', {}, async (point) => {
    await act(async () => useViewer.getState().setSelection({ selectedIds: [start.id] }))
    await point(0, 0, true)
    await point(4, 0, true)
    expect(runs()).toHaveLength(1)
    expect(useViewer.getState().selection.selectedIds).toEqual([start.id])
  })
})

test('landscape: a continuation shows the project depth in plan before and after moving', async () => {
  await plugins()
  const trunk = buriedPipe(-0.3)
  open([trunk], false)
  await drawPipe(
    '2d',
    { continuation: { nodeId: trunk.id, portId: 'end' } },
    async (point, status) => {
      expect(preview()?.reason).toBeUndefined()
      expect(status()?.pane).toBe('2d')
      await act(async () => useViewer.setState({ unit: 'imperial' }))
      expect(status()?.text).toContain(formatMeasurement(0.3, 'imperial'))
      await point(4, 0)
      expect(status()).toMatchObject({
        pane: '2d',
        text: expect.stringContaining(formatMeasurement(0.3, 'imperial')),
      })
    },
  )
})

test('landscape: inspector continuation takes a typed length once and refuses a used socket', async () => {
  await plugins()
  const run = nodeRegistry.get(pipeTool)!.schema.parse({
    parentId: level,
    path: [
      [-2, -0.3, 0],
      [0, -0.3, 0],
    ],
  })
  open([run], false)
  const continuation = { nodeId: run.id, portId: 'end' }
  await drawPipe('3d', { continuation }, async (point) => {
    await point(3, 0)
    expect(preview()?.points).toEqual([[0, -0.3, 0]])
    await key('2')
    expect(preview()?.cursor).toEqual([2, -0.3, 0])
    await key('Enter')
    expect(runs()).toHaveLength(2)
    expect(useEditor.getState().toolDefaults[pipeTool]?.continuation).toBeUndefined()
  })
  await drawPipe('3d', { continuation }, async (point) => {
    await point(3, 0, true)
    expect(preview()?.points).toEqual([])
    await point(0, 0, true)
    expect(preview()?.points).toEqual([])
    expect(runs()).toHaveLength(2)
  })
})

test.each([false, true])(
  'landscape: movement, deletion and undo match direct irrigation plans (branch=%s)',
  async (branch) => {
    await plugins()
    const irrigation = (name: string) =>
      source('@pascal-app/plugin-landscape', `irrigation/${name}.ts`)
    const { planIrrigationTranslation } = await irrigation('movement')
    const { commitIrrigationEdit } = await irrigation('editing')
    const { consolidateIrrigationRuns } = await irrigation('consolidate-runs')
    const { applyIrrigationPlan } = await irrigation('network')
    const { irrigationRunIssues } = await irrigation('run')
    const start = head(0),
      end = head(4),
      side = head(1, 2)
    const equipment = [start, end, side]
    const plans: { create: AnyNode[]; update: { id: string; data: Partial<AnyNode> }[] }[] = []
    const capture = () => {
      const { nodes, drafts, overrides } = preview()!
      plans.push({
        create: [...nodes, ...drafts],
        update: Object.entries(overrides).map(([id, data]) => ({ id, data })),
      })
    }
    open(equipment, false)
    await drawPipe('2d', {}, async (point) => {
      await point(0, 0, true)
      for (const x of branch ? [4] : [2, 4]) {
        await point(x, 0)
        capture()
        await point(x, 0, true)
      }
    })
    if (branch)
      await drawPipe('2d', {}, async (point) => {
        await point(1, 2, true)
        await point(1, 0)
        capture()
        await point(1, 0, true)
        expect(useScene.document.byKind('landscape:irrigation-fitting')).toHaveLength(1)
      })
    const api = createSceneApi(useScene)
    const scene = () => useScene.getState().nodes
    const exercise = () => {
      const before = scene()
      const pipe = runs().find(
        (run) =>
          (run as { startConnection?: { nodeId: string } }).startConnection?.nodeId === start.id,
      )!
      const history = useScene.temporal.getState()
      const record = (edit: () => void) => {
        edit()
        const after = scene()
        expect(after).not.toEqual(before)
        history.undo()
        expect(scene()).toEqual(before)
        history.redo()
        expect(scene()).toEqual(after)
        history.undo()
        return after
      }
      const edits = [start, pipe].flatMap((node) => [
        record(() => {
          commitIrrigationEdit(node, planIrrigationTranslation(node, [0, 0, 1], false, before))
          expect(scene()[start.id]).toMatchObject({ position: [0, 0, 1] })
          for (const run of runs()) expect(irrigationRunIssues(run, scene())).toEqual([])
        }),
        record(() => useScene.getState().deleteNode(node.id)),
      ])
      edits.push(
        record(() => {
          // Alt-drag releases both sockets. The next move must not carry or hold either neighbour.
          commitIrrigationEdit(pipe, planIrrigationTranslation(pipe, [0, 0, 1], true, before), true)
          const next = analyzePortConnectivity(scene()[pipe.id]!, scene())
          expect(next.connections).toEqual([])
          expect(next.held).toEqual({})
        }),
      )
      if (!branch)
        edits.push(
          record(() => {
            applyIrrigationPlan(api, consolidateIrrigationRuns(before, level), level)
            expect(runs()).toHaveLength(1)
            expect(runs()[0]).toMatchObject({
              startConnection: { nodeId: start.id },
              endConnection: { nodeId: end.id },
            })
          }),
        )
      return { before, edits }
    }
    const drawn = exercise()
    open(equipment, false)
    for (const plan of plans) applyIrrigationPlan(api, plan, level)
    expect(exercise()).toEqual(drawn)
  },
)

test('landscape: a rejected or read-only branch leaves the pipe intact for a retry', async () => {
  await plugins()
  const trunk = buriedPipe(-0.3)
  open([trunk, head(0, 2)], false)
  const before = runs()
  await drawPipe('3d', { depth: 0 }, async (point) => {
    await point(0, 2, true)
    await point(0, 0, true)
    expect(preview()?.reason).toContain('depth')
    expect(runs()).toEqual(before)
    await act(async () => useEditor.getState().setToolDefaults(pipeTool, { depth: 0.3 }))
    await point(0, 0)
    expect(preview()?.guide?.body).toBe(true)
    try {
      useScene.getState().setReadOnly(true)
      await point(0, 0, true)
      expect(runs()).toEqual(before)
    } finally {
      useScene.getState().setReadOnly(false)
    }
    await point(0, 0, true)
    expect(runs()).toHaveLength(3)
    expect(useEditor.getState().tool).toBeNull()
    await undo()
    expect(runs()).toEqual(before)
  })
})

test('landscape: grass stops at the slab laid on it', async () => {
  const { GroundAreaNode } = await source(
    '@pascal-app/plugin-landscape',
    'ground-areas/domain/schema.ts',
  )
  const { visibleGrassFootprint } = await source(
    '@pascal-app/plugin-landscape',
    'ground-areas/rendering/footprint.ts',
  )
  const { stairAttachmentUpdates } = await source(
    '@pascal-app/plugin-landscape',
    'ground-access/shared/stair-attachment.ts',
  )
  const area = GroundAreaNode.parse({
    parentId: level,
    surface: 'grass',
    outline: at(-15, -15, 30),
  })
  const footprint = unmoved(
    (nodes) =>
      visibleGrassFootprint(area, { parent: nodes[level], resolve: (id: string) => nodes[id] }),
    [area],
  )
  expect(footprint[0].length).toBe(2)
  expect(unmoved((nodes) => stairAttachmentUpdates(nodes))).toEqual([])
})

test('bath space: fixtures find the walls that have a face', async () => {
  const { bathEndWallMount } = await source(
    '@pascal-app/plugin-bath-space',
    'bath-shower/wall-mount.ts',
  )
  const { BathtubNode } = await source('@pascal-app/plugin-bath-space', 'bathtub/schema.ts')
  const bath = BathtubNode.parse({ parentId: level, rotation: Math.PI / 2 })
  const placed = { ...bath, position: [5, 0, bath.length / 2 + 0.05] }
  const ends = ['left', 'right'].map((end) =>
    unmoved((nodes) => bathEndWallMount(placed, end, [0, 0, 0], 1, nodes), [placed]),
  )
  expect(ends.filter(Boolean).map((mount) => mount.wallId)).toEqual([wall.id])

  const { acquireDividerSession } = await source(
    '@pascal-app/plugin-bath-space',
    'shower-divider/session.ts',
  )
  const page = globalThis.window
  globalThis.window = new EventTarget() as never
  const drawn = unmoved(() => {
    const { session, release } = acquireDividerSession(level)
    const event = (x: number) => ({
      position: [x, 0, 5],
      localPosition: [x, 0, 5],
      nativeEvent: { button: 0, detail: 1, altKey: true },
    })
    emitter.emit('grid:click', event(4) as never)
    emitter.emit('grid:move', event(6) as never)
    const { segments } = session.getSnapshot()
    release()
    return segments.map((segment: { width: number }) => segment.width)
  })
  globalThis.window = page
  expect(drawn).toEqual([2])
})

test('bones: frames the walls and floors that have a shape', async () => {
  const { computeLevel } = await source('@pascal-app/plugin-bones', 'framing/compute.ts')
  const { FramingNode } = await source('@pascal-app/plugin-bones', 'framing/schema.ts')
  const xray = FramingNode.parse({ parentId: level })
  const members = unmoved((nodes) => computeLevel(nodes, { ...xray }).members, [xray])
  expect(members.length).toBeGreaterThan(10)
})

test('streetscape: a lamp finds a wall to hang on, and one on a wall without a line is drawn', async () => {
  const { resolveWallArmPlanAttachment } = await source(
    '@pascal-app/plugin-streetscape',
    'wall-arm-light-placement.ts',
  )
  const { buildCatalogLampFloorplan } = await source(
    '@pascal-app/plugin-streetscape',
    'catalog-lamp-floorplan.ts',
  )
  const mount = unmoved((nodes) => resolveWallArmPlanAttachment(nodes, level, [3, 0.1], 2.2))
  expect(mount.wallId).toBe(wall.id)
  const lamp = (parent: AnyNode) =>
    buildCatalogLampFloorplan(
      {
        id: 'lamp',
        type: 'streetscape:wall-arm-light',
        parentId: parent.id,
        wallId: parent.id,
        side: 'front',
        position: [1, 0, 0],
        rotation: [0, 0, 0],
      },
      { parent },
    )
  const nodes = open()
  expect(lamp(nodes[wall.id]!)).toBeTruthy()
  expect(lamp(made(nodes, 'wall'))).toBeTruthy()
})

test('webxr: the wand hangs a downspout on a gutter and takes it off again', async () => {
  const { linkedSettingsRows } = await source(
    '@webxr/plugin',
    'integrations/pascal-editor/wand/models/linked-settings.ts',
  )
  const segment = RoofSegmentNode.parse({ parentId: level })
  const gutter = GutterNode.parse({ parentId: segment.id, roofSegmentId: segment.id })
  open([{ ...segment, children: [gutter.id] } as typeof segment])
  useScene.getState().createNode(gutter, segment.id)
  const read = () => useScene.getState().nodes[gutter.id] as GutterNode
  const press = (id: RegExp) =>
    linkedSettingsRows(read(), { nodes: useScene.getState().nodes, read, select() {} })
      .find((row: { id: string }) => id.test(row.id))
      .onSelect()
  const hung = () =>
    Object.values(useScene.getState().nodes)
      .filter((node) => node.type === 'downspout')
      .map((node) => downspoutMount(node as DownspoutNode))
  const before = hung().length
  press(/downspout-add$/)
  expect(hung()).toHaveLength(before + 1)
  expect(hung().at(-1)).toEqual({ gutterId: gutter.id, outletId: read().outlets.at(-1)!.id })
  press(/downspout-.*-remove$/)
  expect(hung()).toHaveLength(before)
})

test('webxr: the wand shows the settings a node has and writes no others', async () => {
  const wand = 'integrations/pascal-editor/wand/models'
  const { nestedSettingsRows } = await source('@webxr/plugin', `${wand}/nested-settings.ts`)
  const { linkedSettingsRows } = await source('@webxr/plugin', `${wand}/linked-settings.ts`)
  const { collectXRSettingRows, resolveXRSettingsContext } = await source(
    '@webxr/plugin',
    `${wand}/settings-descriptors.ts`,
  )
  const { applyMultiHeightMode, resolveHomogeneousSelection } = await source(
    '@webxr/plugin',
    `${wand}/selection-fields.ts`,
  )
  const nodes = open()
  const rows = (node: AnyNode) => {
    const api = { nodes, read: () => node, materials: [] }
    const context = resolveXRSettingsContext({ mode: 'select', tool: null, selectedNode: node })
    return [
      ...nestedSettingsRows(node, api),
      ...linkedSettingsRows(node, api),
      ...collectXRSettingRows(context),
    ].map((row) => row.label)
  }
  expect(rows(nodes[wall.id]!)).toContain('thickness')
  expect(rows(nodes[slab.id]!)).toContain('Add opening')
  for (const type of classes) expect(rows(made(nodes, type))).not.toContain('thickness')

  const walls = [wall.id, made(nodes, 'wall').id]
  expect(resolveHomogeneousSelection([wall.id, wall.id], nodes)).toBeNull()
  expect(resolveHomogeneousSelection(walls, nodes)).toBeNull()
  const { parametrics } = nodeRegistry.get('wall')!
  applyMultiHeightMode(walls, 'custom', parametrics)
  applyMultiHeightMode(walls, 'storey', parametrics)
  expect(useScene.getState().nodes[walls[1]!]).toEqual(nodes[walls[1]!])
})
