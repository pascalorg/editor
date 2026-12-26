import { afterEach, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  type AnyNode,
  type AnyNodeId,
  carriedPlace,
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

const level = 'level_a' as AnyNodeId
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
  const shipped = await discoverPlugins()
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
