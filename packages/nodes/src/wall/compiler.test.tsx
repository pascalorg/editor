import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  applyScenePatch,
  BuildingNode,
  DoorNode,
  initializeWallLayout,
  LevelNode,
  RoofNode,
  registerNode,
  SceneMaterial,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { Raycaster, Vector3 } from 'three'
import {
  CompiledNodeChildren,
  createTestEngine,
  FloorElevationSystem,
  GeometrySystem,
  installMountedScene,
  syncCompiledFrames,
  systemViewer,
  ViewerIsland,
} from '../__tests__/harness'
import { doorRenderDefinition } from '../door/definition.render'
import { windowRenderDefinition } from '../window/definition.render'
import { wallRenderDefinition } from './definition.render'

installMountedScene()
test('compiler owns a wall and its openings through a live move, cancel, cutaway and publication', async () => {
  registerNode(wallRenderDefinition)
  registerNode(doorRenderDefinition)
  registerNode(windowRenderDefinition)
  const level = LevelNode.parse({ id: 'level_base', children: ['wall_main'] })
  const wall = WallNode.parse({
    id: 'wall_main',
    start: [1, 0],
    end: [7, 0],
    height: 3,
    thickness: 0.2,
    frontSide: 'exterior',
    parentId: level.id,
    children: ['door_main', 'window_main', 'door_copy'],
  })
  const door = DoorNode.parse({
    id: 'door_main',
    parentId: wall.id,
    wallId: wall.id,
    position: [1.5, 1, 0],
    height: 2,
  })
  const window = WindowNode.parse({
    id: 'window_main',
    parentId: wall.id,
    wallId: wall.id,
    position: [4, 1.5, 0],
  })
  const copy = DoorNode.parse({ ...door, id: 'door_copy', position: [5.4, 1, 0] })
  const all = [level, wall, door, window, copy]
  useScene.setState({
    nodes: Object.fromEntries(all.map((node) => [node.id, node])),
    rootNodeIds: [level.id],
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const view = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <CompiledNodeChildren ids={[wall.id]} />
      <FloorElevationSystem />
      <GeometrySystem />
    </ViewerIsland>,
  )
  const settle = async (action?: () => void) =>
    act(async () => {
      action?.()
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await view.advanceFrames(1, 1 / 60)
      syncCompiledFrames()
    })
  const compiler = engine.compiler
  const wallHit = (x: number) =>
    compiler
      .pick(new Raycaster(new Vector3(x, 1.5, 4), new Vector3(0, 0, -1)))
      .some((hit) => hit.object.userData.nodeId === wall.id)
  try {
    await settle(() => systemViewer.setState({ wallMode: 'up' }))
    for (const node of [wall, door, window]) {
      const frame = compiler.standIns.get(node.id)
      expect(frame).toBeDefined()
      expect(sceneRegistry.nodes.get(node.id)).toBe(frame!)
      expect(frame!.parent).toBeNull()
      expect(frame!.children).toHaveLength(0)
      expect(compiler.islandNodes.has(node.id)).toBe(false)
    }
    const frame = compiler.standIns.get(wall.id)!
    expect(frame.matrixWorld.elements[12]).toBeCloseTo(1)
    expect(compiler.standIns.get(door.id)!.matrixWorld.elements[12]).toBeCloseTo(2.5)
    expect(wallHit(3.6)).toBe(true)
    expect(wallHit(2.5)).toBe(false)
    const panel = (id: string) =>
      [...compiler.identity.nodes.get(id)!]
        .map((key) => compiler.identity.slots.get(key)!.primitive)
        .find((p) => p.part.materialSlot === 'panel')!
    const sharedPanel = panel(door.id).part.positions
    expect(panel(copy.id).part.positions).toBe(sharedPanel)
    expect(panel(copy.id).address).toBe(copy.id)
    expect(panel(copy.id).matrix.equals(panel(door.id).matrix)).toBe(false)
    const traverse = spyOn(frame, 'traverse')
    const hostBuffers = () =>
      [...compiler.identity.nodes.get(wall.id)!].map(
        (key) => compiler.identity.slots.get(key)!.primitive.part.positions,
      )
    const revision = useScene.document.revision()
    await settle(() => {
      useLiveNodeOverrides.getState().set(door.id, { position: [2.6, 1, 0] })
    })
    expect(useScene.document.revision()).toBe(revision)
    expect(wallHit(2.5)).toBe(true)
    expect(wallHit(3.6)).toBe(false)
    expect(panel(door.id).part.positions).toBe(sharedPanel)
    const moved = hostBuffers()
    await settle(() => useLiveNodeOverrides.getState().clear(door.id))
    expect(wallHit(2.5)).toBe(false)
    expect(wallHit(3.6)).toBe(true)
    await settle(() => useLiveNodeOverrides.getState().set(door.id, { position: [2.6, 1, 0] }))
    expect(wallHit(2.5)).toBe(true)
    expect(wallHit(3.6)).toBe(false)
    expect(moved.length).toBeGreaterThan(0)
    expect(hostBuffers().every((buffer, i) => buffer === moved[i])).toBe(true)
    await settle(() => useLiveNodeOverrides.getState().clear(door.id))
    expect(wallHit(2.5)).toBe(false)
    const paint = panel(door.id).material
    const material = SceneMaterial.parse({
      id: 'mat_copy',
      name: 'Door blue',
      material: { properties: { color: '#1842bf' } },
    })
    await settle(() =>
      useScene.getState().updateNode(copy.id, { slots: { panel: 'scene:mat_copy' } }),
    )
    const fallback = panel(copy.id).material
    await settle(() => {
      applyScenePatch({ materialChanges: [{ id: material.id, material }], nodeUpdates: [] })
    })
    expect(panel(copy.id).material).not.toBe(fallback)
    expect(panel(copy.id).part.positions).toBe(sharedPanel)
    expect(panel(copy.id).material).not.toBe(paint)
    expect(panel(door.id).material).toBe(paint)
    await settle(() => useScene.getState().updateNode(copy.id, { width: 0.72 }))
    expect(panel(copy.id).part.positions).not.toBe(sharedPanel)
    expect(panel(door.id).part.positions).toBe(sharedPanel)
    await settle(() => useScene.getState().updateNode(copy.id, { width: door.width }))
    expect(panel(copy.id).part.positions).toBe(sharedPanel)
    // Parts can move between shared pages. Compare each semantic key with its own geometry.
    const shape = () =>
      Object.fromEntries(
        [...compiler.identity.nodes.get(wall.id)!].map((key) => [
          key,
          compiler.identity.slots.get(key)!.primitive.geometryHash,
        ]),
      )
    const initial = shape()
    const neighbour = WallNode.parse({
      id: 'wall_neighbour',
      parentId: level.id,
      start: [7, 0],
      end: [7, 3],
      thickness: 0.2,
    })
    const joinedHost = { ...wall }
    initializeWallLayout([joinedHost, neighbour])
    await settle(() =>
      useScene.getState().applyNodeChanges({
        create: [{ node: neighbour, parentId: level.id }],
        update: [{ id: wall.id, data: { links: joinedHost.links } }],
      }),
    )
    const wallPages = (id: string) =>
      new Set(
        [...compiler.identity.nodes.get(id)!].map(
          (key) => compiler.identity.slots.get(key)!.pageId,
        ),
      )
    const shared = [...wallPages(wall.id)].filter((id) => wallPages(neighbour.id).has(id))
    // The recut wall has left the static page. Its joint must still follow
    // the new neighbour through live motion, cancellation, delete and undo.
    expect(shared).toHaveLength(0)
    const joined = shape()
    expect(joined).not.toEqual(initial)
    await settle(() =>
      useLiveNodeOverrides.getState().set(neighbour.id, { start: [8, 0], end: [8, 3] }),
    )
    expect(shape()).toEqual(initial)
    await settle(() => useLiveNodeOverrides.getState().clear(neighbour.id))
    expect(shape()).toEqual(joined)
    await settle(() => useScene.getState().deleteNode(neighbour.id))
    expect(shape()).toEqual(initial)
    await settle(() => useScene.temporal.getState().undo())
    expect(shape()).toEqual(joined)
    const keys = [...compiler.identity.nodes.get(wall.id)!]
    await settle(() => systemViewer.setState({ wallMode: 'down' }))
    expect(frame.userData.wallHidden).toBe(true)
    await settle(() => systemViewer.setState({ wallMode: 'up' }))
    expect(frame.userData.wallHidden).toBe(false)
    expect([...compiler.identity.nodes.get(wall.id)!]).toEqual(keys)
    expect(traverse).not.toHaveBeenCalled()
    expect(frame.children).toHaveLength(0)
    traverse.mockRestore()
  } finally {
    useLiveNodeOverrides.getState().clearAll()
    await view.unmount()
    await engine.dispose()
  }
})

import { multiLevelWallFixture } from '../../../../fixtures/multi-level-wall'

test('exploded bands keep the base identity and assign a straddling door by centre height once', async () => {
  for (const definition of [wallRenderDefinition, doorRenderDefinition, windowRenderDefinition])
    registerNode(definition)
  const { doc, building, levels, walls, openings } = multiLevelWallFixture()
  const wall = walls[0]!,
    door = openings[0]!
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode(door.id, { position: [2, 3.2, 0] }),
  )
  const original = systemViewer.getState()
  systemViewer.setState({ levelMode: 'exploded', hideLevelsAboveSelection: false, wallMode: 'up' })
  useScene.setState({ nodes: doc.snapshot().nodes, rootNodeIds: [building.id] })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const view = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <CompiledNodeChildren ids={[wall.id]} />
      <FloorElevationSystem />
      <GeometrySystem />
    </ViewerIsland>,
  )
  const settle = async () =>
    act(async () => {
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await view.advanceFrames(1, 1 / 60)
      syncCompiledFrames()
    })
  const compiler = engine.compiler
  const parts = (id: string) =>
    [...(compiler.identity.nodes.get(id) ?? [])].map(
      (key) => compiler.identity.slots.get(key)!.primitive,
    )
  const storeys = (id: string) => new Set(parts(id).map((p) => p.storeyId))
  try {
    await settle()
    expect(storeys(wall.id)).toEqual(new Set(levels.map((l) => l.id)))
    expect(new Set(parts(wall.id).map((p) => p.address))).toEqual(new Set([wall.id]))
    expect(storeys(door.id)).toEqual(new Set([levels[1]!.id]))
    const count = parts(door.id).length
    expect(count).toBeGreaterThan(0)
    for (const [index, level] of levels.entries()) {
      const band = parts(wall.id).filter((p) => p.storeyId === level.id)
      expect(Math.min(...band.map((p) => p.part.bounds[1]))).toBeCloseTo(index * 3, 4)
      expect(Math.max(...band.map((p) => p.part.bounds[4]))).toBeCloseTo((index + 1) * 3, 4)
    }
    systemViewer.setState({ levelMode: 'stacked' })
    await settle()
    expect(storeys(wall.id)).toEqual(new Set([levels[0]!.id]))
    expect(storeys(door.id)).toEqual(new Set([levels[0]!.id]))
    expect(parts(door.id)).toHaveLength(count)
    expect(Math.max(...parts(wall.id).map((p) => p.part.bounds[4]))).toBeCloseTo(9, 4)
    expect(compiler.standIns.get(wall.id)!.children).toHaveLength(0)
  } finally {
    await view.unmount()
    await engine.dispose()
    doc.dispose()
    systemViewer.setState({
      levelMode: original.levelMode,
      hideLevelsAboveSelection: original.hideLevelsAboveSelection,
      wallMode: original.wallMode,
    })
  }
})

test('a wall is cut at the level over it once that level stops being the roof, and only then', async () => {
  registerNode(wallRenderDefinition)
  const level = (n: number, children: string[]) =>
    LevelNode.parse({ id: `level_${n}`, parentId: 'building_role', level: n, height: 3, children })
  const wall = WallNode.parse({
    id: 'wall_role',
    parentId: 'level_0',
    start: [0, 0],
    end: [4, 0],
    height: 5,
  })
  initializeWallLayout([wall])
  const nodes: AnyNode[] = [
    BuildingNode.parse({ id: 'building_role', children: ['level_0', 'level_1'] }),
    level(0, [wall.id]),
    level(1, ['roof_role']),
    wall,
    RoofNode.parse({ id: 'roof_role', parentId: 'level_1' }),
  ]
  const original = systemViewer.getState()
  systemViewer.setState({ levelMode: 'exploded', hideLevelsAboveSelection: false, wallMode: 'up' })
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: ['building_role' as AnyNode['id']],
  })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const view = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <CompiledNodeChildren ids={[wall.id]} />
    </ViewerIsland>,
  )
  const settle = () =>
    act(async () => {
      await engine.documentCompiler!.settle(() => Promise.resolve())
    })
  const storeys = () =>
    [...engine.compiler.identity.nodes.get(wall.id)!].map(
      (key) => engine.compiler.identity.slots.get(key)!.primitive.storeyId,
    )
  const room = (id: string) =>
    ZoneNode.parse({
      id,
      parentId: 'level_1',
      name: id,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
      ],
    })
  try {
    await settle()
    expect(new Set(storeys())).toEqual(new Set(['level_0']))
    const built = spyOn(wallRenderDefinition.compiledGeometry!, 'dependencies')
    const { createNode, deleteNode, updateNode } = useScene.getState()
    // Nothing a storey holds: the level is still the roof.
    createNode(RoofNode.parse({ id: 'roof_second', parentId: 'level_1' }), 'level_1')
    await settle()
    expect(built).not.toHaveBeenCalled()

    createNode(room('zone_first'), 'level_1')
    await settle()
    expect(new Set(storeys())).toEqual(new Set(['level_0', 'level_1']))

    built.mockClear()
    createNode(room('zone_second'), 'level_1')
    updateNode('zone_first', { name: 'Attic' })
    updateNode('level_1', { name: 'Attic' })
    await settle()
    expect(built).not.toHaveBeenCalled()

    deleteNode('zone_first')
    deleteNode('zone_second')
    await settle()
    expect(new Set(storeys())).toEqual(new Set(['level_0']))
    built.mockRestore()
  } finally {
    await view.unmount()
    await engine.dispose()
    systemViewer.setState({
      levelMode: original.levelMode,
      hideLevelsAboveSelection: original.hideLevelsAboveSelection,
      wallMode: original.wallMode,
    })
  }
})

import { mountWalls } from '../__tests__/compiled-scene'

test('corner window geometry follows the partner opening even when the host and its joints are unchanged', async () => {
  const level = LevelNode.parse({ children: ['wall_a', 'wall_b'] })
  const a = WallNode.parse({
    id: 'wall_a',
    parentId: level.id,
    start: [4, 0],
    end: [0, 0],
    children: ['window_a'],
  })
  const b = WallNode.parse({
    id: 'wall_b',
    parentId: level.id,
    start: [0, 0],
    end: [0, 3],
    children: ['window_b'],
  })
  const left = WindowNode.parse({
    id: 'window_a',
    parentId: a.id,
    wallId: a.id,
    position: [3.5, 1.5, 0],
    width: 1,
    corner: { end: 'end', partnerId: 'window_b', post: 'none' },
  })
  const right = WindowNode.parse({
    id: 'window_b',
    parentId: b.id,
    wallId: b.id,
    position: [0.5, 1.5, 0],
    width: 1,
    corner: { end: 'start', partnerId: 'window_a', post: 'none' },
  })
  initializeWallLayout([a, b, left, right])
  useScene.setState({
    nodes: Object.fromEntries([level, a, b, left, right].map((node) => [node.id, node])),
    rootNodeIds: [level.id],
  })
  const view = await mountWalls([a.id, b.id])
  try {
    await view.settle()
    const shape = () => view.parts(left.id).map((part) => [part.partId, part.bufferHash])
    const before = shape()
    expect(before.length).toBeGreaterThan(0)
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(right.id, { corner: undefined }),
    )
    await view.settle()
    expect(shape()).not.toEqual(before)
  } finally {
    await view.dispose()
  }
})

test('a wall is cut again when the level over it turns from a roof into a storey, and back', async () => {
  const levels = [0, 1, 2].map((level) =>
    LevelNode.parse({
      id: `level_${level}`,
      parentId: 'building_a',
      level,
      height: 3,
      children: [level ? `roof_${level}` : 'wall_a'],
    }),
  )
  const building = BuildingNode.parse({ id: 'building_a', children: levels.map(({ id }) => id) })
  const roofs = [1, 2].map((level) =>
    RoofNode.parse({ id: `roof_${level}`, parentId: `level_${level}` }),
  )
  const line = { start: [0, 0], end: [8, 0] } as const
  const wall = WallNode.parse({
    id: 'wall_a',
    parentId: 'level_0',
    ...line,
    height: 2.6,
    endHeightOffset: 1.5,
  })
  useScene.setState({
    nodes: Object.fromEntries([building, ...levels, ...roofs, wall].map((node) => [node.id, node])),
    rootNodeIds: [building.id],
  })
  const { levelMode } = useViewer.getState()
  useViewer.setState({ levelMode: 'exploded' })
  const view = await mountWalls([wall.id])
  const storeys = () =>
    [...view.engine.compiler.identity.nodes.get(wall.id)!]
      .map((key) => view.engine.compiler.identity.slots.get(key)!.primitive.storeyId)
      .filter((id, index, all) => all.indexOf(id) === index)
      .sort()
  try {
    await view.settle()
    expect(storeys()).toEqual(['level_0'])
    // The level it reaches, and one over that, which it does not reach.
    for (const parentId of ['level_1', 'level_2'] as const) {
      const added = WallNode.parse({ id: `wall_${parentId}`, parentId, ...line })
      useScene.getState().createNode(added, parentId)
      await view.settle()
      expect(storeys()).toEqual(['level_0', 'level_1'])
      useScene.getState().deleteNode(added.id)
      await view.settle()
      expect(storeys()).toEqual(['level_0'])
    }
  } finally {
    await view.dispose()
    useViewer.setState({ levelMode })
  }
})

/** A tall wall in exploded view, by the storeys it is cut at and the height each part begins. */
async function tallWall(nodes: AnyNode[], height: number) {
  const wall = WallNode.parse({
    id: 'wall_tall',
    parentId: 'level_0',
    start: [0, 0],
    end: [8, 0],
    height,
  })
  const levels = nodes.filter((node) => node.type === 'level')
  const building = BuildingNode.parse({
    id: 'building_a',
    children: levels.map(({ id }) => id),
  })
  const scene = [building, ...nodes, wall].map((node) =>
    node.id === 'level_0' ? { ...node, children: [wall.id] } : node,
  )
  useScene.setState({
    nodes: Object.fromEntries(scene.map((node) => [node.id, node])),
    rootNodeIds: [building.id],
  })
  const { levelMode } = useViewer.getState()
  useViewer.setState({ levelMode: 'exploded' })
  const view = await mountWalls([wall.id])
  const cuts = async () => {
    await view.settle()
    const from: Record<string, number> = {}
    for (const key of view.engine.compiler.identity.nodes.get(wall.id)!) {
      const { part, matrix, storeyId } = view.engine.compiler.identity.slots.get(key)!.primitive
      const y = part.bounds[1] + matrix.elements[13]!
      from[storeyId] = Math.min(from[storeyId] ?? Number.POSITIVE_INFINITY, y)
    }
    return Object.fromEntries(
      Object.entries(from)
        .sort()
        .map(([id, y]) => [id, Math.round(y * 100) / 100]),
    )
  }
  return {
    cuts,
    dispose: async () => {
      await view.dispose()
      useViewer.setState({ levelMode })
    },
  }
}
const storey = (level: number, children: string[] = []) =>
  LevelNode.parse({ id: `level_${level}`, parentId: 'building_a', level, height: 3, children })
const area: [number, number][] = [
  [0, 0],
  [8, 0],
  [8, 6],
  [0, 6],
]

test('a wall is cut where a storey stands now, also when a floor below it raised that storey', async () => {
  const plate = (level: number) =>
    SlabNode.parse({
      id: `slab_${level}`,
      parentId: `level_${level}`,
      polygon: area,
      plateRole: 'base',
      zoneIds: [`zone_${level}`],
    })
  const room = (level: number) =>
    ZoneNode.parse({
      id: `zone_${level}`,
      parentId: `level_${level}`,
      name: 'Room',
      polygon: area,
      spaceRole: 'room',
    })
  const view = await tallWall(
    [
      storey(0),
      storey(1, ['slab_1', 'zone_1']),
      storey(2, ['slab_2', 'zone_2']),
      ...[1, 2].flatMap((level) => [plate(level), room(level)]),
    ],
    8,
  )
  try {
    expect(await view.cuts()).toMatchObject({ level_1: 3, level_2: 6 })
    useScene.getState().updateNode('slab_1' as AnyNode['id'], { floorHeight: 0.55 })
    expect(await view.cuts()).toMatchObject({ level_1: 3, level_2: 6.5 })
  } finally {
    await view.dispose()
  }
})

test('a wall is cut at a storey that is added over it, and whole again without it', async () => {
  const view = await tallWall([storey(0)], 5)
  try {
    expect(Object.keys(await view.cuts())).toEqual(['level_0'])
    useScene.getState().createNode(storey(1), 'building_a' as AnyNode['id'])
    expect(await view.cuts()).toMatchObject({ level_1: 3 })
    useScene.getState().deleteNode('level_1' as AnyNode['id'])
    expect(Object.keys(await view.cuts())).toEqual(['level_0'])
  } finally {
    await view.dispose()
  }
})

test('what a kind registered later says of a level is followed like any other change', async () => {
  const roof = RoofNode.parse({ id: 'roof_1', parentId: 'level_1' })
  const crate = { ...roof, id: 'crate_1', type: 'test:crate' } as unknown as AnyNode
  const view = await tallWall([storey(0), storey(1, [roof.id, crate.id]), roof, crate], 5)
  try {
    expect(Object.keys(await view.cuts())).toEqual(['level_0'])
    registerNode({
      ...wallRenderDefinition,
      kind: 'test:crate',
      elementBase: undefined,
      compiledGeometry: undefined,
      capabilities: { floorPlaced: { footprint: () => ({ dimensions: [1, 1, 1] }) } },
    } as never)
    expect(Object.keys(await view.cuts())).toEqual(['level_0', 'level_1'])
    useScene.getState().deleteNode(crate.id)
    expect(Object.keys(await view.cuts())).toEqual(['level_0'])
  } finally {
    await view.dispose()
  }
})

import { slabRenderDefinition } from '../slab/definition.render'

test('a doorway can replay a floor cut only until another scene input changes', async () => {
  const recipe = { ...slabRenderDefinition.compiledGeometry!, createWorker: undefined }
  const built = spyOn(recipe, 'build')
  registerNode({ ...slabRenderDefinition, compiledGeometry: recipe })
  const level = storey(0, ['wall_host', 'slab_floor', 'zone_a'])
  const wall = WallNode.parse({
    id: 'wall_host',
    parentId: level.id,
    start: [0, 0],
    end: [8, 0],
    children: ['door_test'],
    thickness: 0.2,
  })
  const door = DoorNode.parse({
    id: 'door_test',
    parentId: wall.id,
    wallId: wall.id,
    position: [1, 0.9, 0],
    height: 2,
  })
  const room = ZoneNode.parse({
    id: 'zone_a',
    parentId: level.id,
    polygon: area,
    spaceRole: 'room',
    name: 'Room',
  })
  const slab = SlabNode.parse({
    id: 'slab_floor',
    boundary: 'auto',
    parentId: level.id,
    polygon: area,
    plateRole: 'base',
    zoneIds: [room.id],
  })
  const building = BuildingNode.parse({ id: 'building_a', children: [level.id] })
  useScene.setState({
    nodes: Object.fromEntries(
      [building, level, wall, door, room, slab].map((node) => [node.id, node]),
    ),
    rootNodeIds: [building.id],
  })
  const view = await mountWalls([wall.id, slab.id])
  const move = async (x: number) => {
    useScene.getState().updateNode(door.id, { position: [x, 0.9, 0] })
    view.engine.documentCompiler!.invalidateNode(slab.id)
    await view.settle()
    return view.parts(slab.id).map((p) => p.bufferHash)
  }
  try {
    await view.settle()
    const first = await move(2)
    expect(first.length).toBeGreaterThan(0)
    const other = await move(4)
    expect(first).not.toEqual(other)
    built.mockClear()
    expect(await move(2)).toEqual(first)
    expect(built).not.toHaveBeenCalled()
    useScene.getState().updateNode(wall.id, { thickness: 0.4 })
    await view.settle()
    built.mockClear()
    const changed = await move(4)
    expect(built).toHaveBeenCalled()
    expect(changed).not.toEqual(other)
  } finally {
    built.mockRestore()
    await view.dispose()
  }
})
