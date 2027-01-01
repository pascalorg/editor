// @ts-expect-error — Bun is the test runner, not a production dependency.
import { expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  CeilingNode,
  DoorNode,
  getWallTop,
  ItemNode,
  LevelNode,
  roomWallInputs,
  SceneDocument,
  SeparatorNode,
  SlabNode,
  sceneRegistry,
  useScene,
  WallNode,
  wallSupportForNodes,
  ZoneNode,
} from '@pascal-app/core'
import { Box3, Group, Mesh, Vector3 } from 'three'
import { multiLevelWallFixture } from '../../../../../fixtures/multi-level-wall'
import { notifyWallRebuilt } from '../../systems/wall/wall-rebuild-notifications'
import { DocumentWallCache } from './document-wall-cache'
import {
  type DocumentRoomWall,
  documentWallFootprints,
  documentWallWorldBox,
  RoomBoundsGrid,
} from './document-walls'

test('opening edits retain other levels and reuse footprints until their revision changes', () => {
  const document = new SceneDocument()
  const meta = { origin: 'local', history: 'record' } as const
  const first = LevelNode.parse({ id: 'level_first' }),
    second = LevelNode.parse({ id: 'level_second', level: 1 })
  const walls = [first, second].map((level, index) =>
    WallNode.parse({
      id: `wall_cache_${index}`,
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      height: 3,
    }),
  )
  const door = DoorNode.parse({
    id: 'door_cache',
    parentId: walls[0]!.id,
    position: [2, 1, 0],
    width: 1,
    height: 2,
  })
  document.transact(meta, (tx) =>
    tx.createNodes([first, second, ...walls, door].map((node) => ({ node }))),
  )
  const cache = new DocumentWallCache()
  const read = () => cache.read(document.view().nodes, [first.id, second.id])
  const before = read()
  const previous = new Map()
  const footprints = documentWallFootprints(before, previous)
  document.transact(meta, (tx) => tx.updateNode(door.id, { width: 1.5 }))
  const after = read()
  expect(after[0]!.openings[0]!.t0).toBe(0.3125)
  expect(after[0]).not.toBe(before[0])
  expect(after[1]).toBe(before[1])
  expect(documentWallFootprints(after, new Map(), previous)[1]).toBe(footprints[1])
  const stable = read()
  expect(stable[0]).toBe(after[0])
  expect(stable[1]).toBe(after[1])
})

test('spatial wall queries match a bounds oracle, including long walls', () => {
  const document = new SceneDocument()
  const level = LevelNode.parse({ id: 'level_grid' })
  const walls = Array.from({ length: 100 }, (_, index) =>
    WallNode.parse({
      id: `wall_grid_${index}`,
      parentId: level.id,
      start: [index * 10, 0],
      end: [index * 10 + 4, 0],
      height: 3,
    }),
  )
  document.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([level, ...walls].map((node) => ({ node }))),
  )
  const input = new DocumentWallCache().read(document.view().nodes, [level.id])
  const grid = new RoomBoundsGrid<DocumentRoomWall>()
  for (const wall of input) grid.add(wall, documentWallWorldBox(wall))
  const box = new Box3(new Vector3(20, 0.35, -1), new Vector3(24, 1.6, 1))
  const oracle = input.filter((wall) =>
    new Box3()
      .setFromPoints(
        wall.footprint.flatMap(([x, z]) => [
          new Vector3(x, wall.bottom, z),
          new Vector3(x, Math.max(...wall.top), z),
        ]),
      )
      .intersectsBox(box),
  )
  expect(grid.near(box).map((wall) => wall.id)).toEqual(oracle.map((wall) => wall.id))
  expect(grid.near(box)).toHaveLength(1)
})

test('a tile tests local walls and door holes in order without scanning the whole tower', () => {
  const grid = new RoomBoundsGrid<string>()
  const bounds = (x: number, y: number, width: number) =>
    new Box3(new Vector3(x, y, 0), new Vector3(x + width, y + 2, 1))
  const ray = bounds(-1, 90, 4)
  grid.add('first', bounds(2, 90, 1))
  grid.add('long', bounds(-30000, 90, 60000))
  for (let floor = 0; floor < 100; floor++) grid.add(String(floor), bounds(-1, floor * 3, 6))
  const hits = spyOn(Box3.prototype, 'intersectsBox')
  try {
    expect(grid.near(ray)).toEqual(['first', 'long', '30'])
    expect(hits.mock.calls.length).toBeLessThan(6)
  } finally {
    hits.mockRestore()
  }
})

test('large floor plans retain every unchanged triangulation after a local edit', () => {
  const level = LevelNode.parse({ id: 'level_plans' })
  const wall = WallNode.parse({ id: 'wall_plan', parentId: level.id, start: [0, 0], end: [4, 0] })
  const [input] = roomWallInputs({ [level.id]: level, [wall.id]: wall }, level.id)
  const walls = Array.from({ length: 6200 }, (_, index) => ({
    ...input!,
    id: `wall_plan_${index}` as const,
    levelIndex: Math.floor(index / 124),
  }))
  const previous = new Map()
  const before = documentWallFootprints(walls, previous)
  const edited = walls.map((entry, i) =>
    i === 3
      ? {
          ...entry,
          revision: 'moved',
          mapFootprints: entry.mapFootprints.map((ring) =>
            ring.map(([x, z]): [number, number] => [x + 1, z]),
          ),
        }
      : { ...entry },
  )
  const after = documentWallFootprints(edited, new Map(), previous)
  expect(after.length).toBeGreaterThanOrEqual(walls.length)
  expect(after.filter((entry, i) => entry.triangles !== before[i]!.triangles)).toHaveLength(1)
  expect(after[3]!.triangles).not.toEqual(before[3]!.triangles)
})

test('building edits invalidate legacy child-linked levels', () => {
  const building = BuildingNode.parse({ id: 'building_legacy', children: ['level_legacy'] })
  const level = LevelNode.parse({ id: 'level_legacy', parentId: null })
  const wall = WallNode.parse({ id: 'wall_legacy', parentId: level.id, start: [0, 0], end: [4, 0] })
  const nodes = Object.fromEntries([building, level, wall].map((node) => [node.id, node]))
  const cache = new DocumentWallCache()
  const before = cache.read(nodes, [level.id])[0]!
  const moved = {
    ...nodes,
    [building.id]: { ...building, position: [10, 0, 0] as [number, number, number] },
  }
  const after = cache.read(moved, [level.id])[0]!
  expect(after.footprint[0]![0] - before.footprint[0]![0]).toBeCloseTo(10)
})

for (const kind of ['zone', 'wall', 'ceiling'] as const) {
  test(`upper-storey ${kind} edits invalidate lower wall tops in both caches`, () => {
    const polygon = (x: number): [number, number][] => [
      [x, 0],
      [x + 4, 0],
      [x + 4, 4],
      [x, 4],
    ]
    const building = BuildingNode.parse({
      id: 'building_stack',
      children: ['level_low', 'level_high'],
    })
    const low = LevelNode.parse({ id: 'level_low', parentId: null, height: 3 })
    const high = LevelNode.parse({ id: 'level_high', parentId: null, level: 1, height: 3 })
    const left = ZoneNode.parse({
      id: 'zone_left',
      name: 'Left',
      parentId: low.id,
      polygon: polygon(0),
      spaceRole: 'room',
    })
    const right = ZoneNode.parse({
      id: 'zone_right',
      name: 'Right',
      parentId: low.id,
      polygon: polygon(6),
      spaceRole: 'room',
    })
    const baseA = SlabNode.parse({
      id: 'slab_left',
      parentId: low.id,
      polygon: polygon(0),
      plateRole: 'base',
      zoneIds: [left.id],
      floorHeight: 0,
      referenceFloorElevation: 0,
      elevation: 0,
    })
    const baseB = SlabNode.parse({
      id: 'slab_right',
      parentId: low.id,
      polygon: polygon(6),
      plateRole: 'base',
      zoneIds: [right.id],
      floorHeight: 1,
      referenceFloorElevation: 0,
      elevation: 1,
    })
    const wall = WallNode.parse({ id: 'wall_low', parentId: low.id, start: [0, 0], end: [4, 0] })
    const upper =
      kind === 'wall'
        ? WallNode.parse({ id: 'wall_upper', parentId: high.id, start: [0, 1], end: [4, 1] })
        : kind === 'zone'
          ? ZoneNode.parse({
              id: 'zone_upper',
              name: 'Upper',
              parentId: high.id,
              polygon: polygon(0),
            })
          : CeilingNode.parse({ id: 'ceiling_upper', parentId: high.id, polygon: polygon(0) })
    low.children = [left.id, right.id, baseA.id, baseB.id, wall.id]
    high.children = [upper.id]
    const nodes = Object.fromEntries(
      [building, low, high, left, right, baseA, baseB, wall, upper].map((node) => [node.id, node]),
    )
    const cache = new DocumentWallCache()
    const before = cache.read(nodes, [low.id])[0]!
    const expanded =
      upper.type === 'wall'
        ? { ...upper, end: [10, 1] as [number, number] }
        : {
            ...upper,
            polygon: [
              [0, 0],
              [10, 0],
              [10, 4],
              [0, 4],
            ] as [number, number][],
          }
    const next = { ...nodes, [upper.id]: expanded }
    const support = wallSupportForNodes(wall, next)
    const expected = getWallTop(wall, low.id, next, support.elevation, 0)
    expect(expected).toBeGreaterThan(before.top[0])
    expect(roomWallInputs(next, low.id)[0]!.top[0]).toBeCloseTo(expected)
    expect(cache.read(next, [low.id])[0]!.top[0]).toBeCloseTo(expected)
  })
}

test.each(['wall', 'zone', 'ceiling'] as const)(
  '%s edits recompute only their level and the one below',
  (kind) => {
    const document = new SceneDocument()
    const meta = { origin: 'local', history: 'record' } as const
    const building = BuildingNode.parse({ id: 'building_scoped' })
    const levels = Array.from({ length: 4 }, (_, level) =>
      LevelNode.parse({ id: `level_scoped_${level}`, level, parentId: building.id }),
    )
    const walls = levels.map((level, index) =>
      WallNode.parse({
        id: `wall_scoped_${index}`,
        parentId: level.id,
        start: [0, 0],
        end: [4, 0],
      }),
    )
    const polygon = [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ]
    const edited =
      kind === 'wall'
        ? walls[2]!
        : kind === 'zone'
          ? ZoneNode.parse({ id: 'zone_scoped', name: 'Upper', parentId: levels[2]!.id, polygon })
          : CeilingNode.parse({ id: 'ceiling_scoped', parentId: levels[2]!.id, polygon })
    document.transact(meta, (tx) =>
      tx.createNodes(
        [building, ...levels, ...walls, ...(kind === 'wall' ? [] : [edited])].map((node) => ({
          node,
        })),
      ),
    )
    const cache = new DocumentWallCache()
    const ids = levels.map((level) => level.id)
    const before = cache.read(document.view().nodes, ids)
    const coreBefore = ids.map((id) => roomWallInputs(document.view().nodes, id))
    document.transact(meta, (tx) =>
      tx.updateNode(
        edited.id,
        kind === 'wall'
          ? { thickness: 0.4 }
          : {
              polygon: [
                [0, 0],
                [5, 0],
                [5, 4],
                [0, 4],
              ],
            },
      ),
    )
    const after = cache.read(document.view().nodes, ids)
    const coreAfter = ids.map((id) => roomWallInputs(document.view().nodes, id))
    for (const index of [0, 3]) {
      expect(after[index]).toBe(before[index])
      expect(coreAfter[index]).toBe(coreBefore[index])
    }
    for (const index of [1, 2]) {
      expect(after[index]).not.toBe(before[index])
      expect(coreAfter[index]).not.toBe(coreBefore[index])
    }
  },
)

test('an opening edit does not recompute slab support on an unaffected level', () => {
  const levels = [0, 1].map((level) => LevelNode.parse({ id: `level_support_${level}`, level }))
  let supportReads = 0
  const walls = levels.map((level, index) =>
    WallNode.parse({ id: `wall_support_${index}`, parentId: level.id, start: [0, 0], end: [4, 0] }),
  )
  Object.defineProperty(walls[1], 'supportOffset', {
    enumerable: false,
    get: () => {
      supportReads++
      return 0
    },
  })
  const door = DoorNode.parse({
    id: 'door_support',
    parentId: walls[0]!.id,
    position: [2, 1, 0],
    height: 2,
    width: 1,
  })
  walls[0]!.children = [door.id]
  const nodes = Object.fromEntries([...levels, ...walls, door].map((node) => [node.id, node]))
  const cache = new DocumentWallCache()
  const ids = levels.map((level) => level.id)
  const before = cache.read(nodes, ids)
  supportReads = 0
  const after = cache.read({ ...nodes, [door.id]: { ...door, width: 1.5 } }, ids)
  expect(after[0]!.openings[0]!.t0).toBe(0.3125)
  expect(after[1]).toBe(before[1])
  expect(supportReads).toBe(0)
})

test('separator moves update face bases in both caches without rewriting room zones', () => {
  const document = new SceneDocument()
  const meta = { origin: 'local', history: 'record' } as const
  const level = LevelNode.parse({ id: 'level_separator' })
  const ring = [
    [0, 0],
    [8, 0],
    [8, 6],
    [0, 6],
  ] as [number, number][]
  const walls = ring.map((start, index) =>
    WallNode.parse({
      id: `wall_separator_${index}`,
      parentId: level.id,
      start,
      end: ring[(index + 1) % ring.length],
      height: 3,
    }),
  )
  const separator = SeparatorNode.parse({
    id: 'separator_bases',
    parentId: level.id,
    start: [4, 0],
    end: [4, 6],
  })
  const zones = [0, 4].map((x, index) =>
    ZoneNode.parse({
      id: `zone_separator_${index}`,
      parentId: level.id,
      name: 'Room',
      spaceRole: 'room',
      floor: { elevation: index === 0 ? 0.35 : 0.7 },
      polygon: [
        [x, 0],
        [x + 4, 0],
        [x + 4, 6],
        [x, 6],
      ],
    }),
  )
  const slab = SlabNode.parse({
    id: 'slab_separator',
    parentId: level.id,
    plateRole: 'base',
    boundary: 'auto',
    zoneIds: zones.map((zone) => zone.id),
    elevation: 0.7,
    floorHeight: 0.7,
    thickness: 0.1,
    polygon: [
      [-0.1, -0.1],
      [8.1, -0.1],
      [8.1, 6.1],
      [-0.1, 6.1],
    ],
  })
  document.transact(meta, (tx) =>
    tx.createNodes([level, ...walls, separator, ...zones, slab].map((node) => ({ node }))),
  )
  const cache = new DocumentWallCache()
  const before = cache
    .read(document.view().nodes, [level.id])
    .find((wall) => wall.id === walls[0]!.id)!
  const coreBefore = roomWallInputs(document.view().nodes, level.id)
  const zoneBefore = document.view().nodes[zones[0]!.id]
  document.transact(meta, (tx) => tx.updateNode(separator.id, { start: [3, 0], end: [3, 6] }))
  const nodes = document.view().nodes
  expect(nodes[zones[0]!.id]).toBe(zoneBefore)
  const support = wallSupportForNodes(nodes[walls[0]!.id] as WallNode, nodes)
  expect(support.faceBottom.a.some((span) => span.end === 3 / 8)).toBe(true)
  const coreAfter = roomWallInputs(nodes, level.id)
  expect(coreAfter).not.toBe(coreBefore)
  expect(coreAfter.find((wall) => wall.id === walls[0]!.id)!.baseSpans).not.toEqual(
    before.baseSpans,
  )
  const after = cache.read(nodes, [level.id]).find((wall) => wall.id === walls[0]!.id)!
  expect(after).not.toBe(before)
  expect(after.baseSpans).toEqual(coreAfter.find((wall) => wall.id === after.id)!.baseSpans)
  expect(after.bodySections).not.toEqual(before.bodySections)
})

test('cached levels inspect each item root once and refresh changed cutter artifacts', () => {
  const level = LevelNode.parse({ id: 'level_item_cache' })
  const wall = WallNode.parse({
    id: 'wall_item_cache',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    children: ['item_cached'],
  })
  const item = ItemNode.parse({
    id: 'item_cached',
    parentId: wall.id,
    asset: {
      id: 'art',
      name: 'Art',
      category: 'art',
      thumbnail: '',
      src: '/art.glb',
    },
  })
  const nodes = Object.fromEntries([level, wall, item].map((node) => [node.id, node]))
  const root = new Group()
  const model = new Group()
  const mesh = new Mesh()
  model.add(mesh)
  root.add(model)
  sceneRegistry.nodes.set(item.id, root)
  const traverse = spyOn(root, 'traverse')
  const previous = useScene.getState()
  useScene.setState({ nodes })
  try {
    const cache = new DocumentWallCache()
    expect(cache.read(nodes, [level.id])).toHaveLength(1)
    for (const ignored of [1, 2, 3]) {
      expect(
        cache.read({ ...nodes, ignored: LevelNode.parse({ id: `level_ignored_${ignored}` }) }, [
          level.id,
        ]),
      ).toHaveLength(1)
    }
    expect(traverse).toHaveBeenCalledTimes(1)
    // A producer can replace nested content without replacing the registered item root.
    mesh.userData.name = 'cut:wall'
    notifyWallRebuilt(wall.id)
    expect(cache.read(nodes, [level.id])).toHaveLength(0)
    expect(traverse).toHaveBeenCalledTimes(2)
    expect(cache.read(nodes, [level.id])).toHaveLength(0)
    expect(traverse).toHaveBeenCalledTimes(2)
    model.remove(mesh)
    notifyWallRebuilt(wall.id)
    expect(cache.read(nodes, [level.id])).toHaveLength(1)
    expect(traverse).toHaveBeenCalledTimes(3)
    const replacement = new Group().add(Object.assign(new Mesh(), { name: 'cutout' }))
    sceneRegistry.nodes.set(item.id, replacement)
    expect(cache.read(nodes, [level.id])).toHaveLength(0)
    sceneRegistry.nodes.delete(item.id)
    expect(cache.read(nodes, [level.id])).toHaveLength(1)
  } finally {
    traverse.mockRestore()
    sceneRegistry.nodes.delete(item.id)
    useScene.setState(previous)
    mesh.geometry.dispose()
  }
})

test('multi-level wall, upper door and distant covering slab edits refresh every bounded level and the base', () => {
  const { doc, walls, levels, openings, slabs } = multiLevelWallFixture()
  const meta = { origin: 'local', history: 'record' } as const
  const ids = levels.map((l) => l.id)
  const cache = new DocumentWallCache()
  const read = () => cache.read(doc.retainedView().nodes, ids).filter((w) => w.id === walls[0]!.id)
  const before = read()
  doc.transact(meta, (tx) =>
    tx.updateNode(openings[0]!.id, { verticalAnchor: 'floor', width: 1.2 }),
  )
  const doors = read()
  expect(doors).toHaveLength(3)
  for (const [i, wall] of doors.entries()) {
    expect(wall).not.toBe(before[i])
    expect(wall.openings[0]?.sill).toBe(3)
  }
  doc.transact(meta, (tx) =>
    tx.updateNode(walls[0]!.id, {
      thickness: 0.4,
      top: { target: levels[2]!.id, feature: 'elevation', offset: 0.4 },
    }),
  )
  const widened = read()
  for (const [i, wall] of widened.entries()) expect(wall.footprint).not.toEqual(doors[i]!.footprint)
  doc.transact(meta, (tx) => tx.updateNode(slabs[2]!.id, { elevation: 0.5, thickness: 0.3 }))
  const clamped = read()
  for (const [i, wall] of clamped.entries()) {
    expect(wall).not.toBe(widened[i])
    expect(wall.top[0]).toBeCloseTo(6.2)
  }
  doc.transact(meta, (tx) => tx.updateNode(slabs[1]!.id, { elevation: 0.2 }))
  for (const wall of read()) expect(wall.openings[0]?.sill).toBeCloseTo(3.2)
})

test.each(['height', 'baseElevation'] as const)(
  'intermediate level %s edits refresh a distant base wall clamped by the top slab',
  (field) => {
    const { doc, levels, walls, building } = multiLevelWallFixture()
    const meta = { origin: 'local', history: 'record' } as const
    const fourth = LevelNode.parse({ parentId: building.id, level: 3, height: 3 })
    const covering = SlabNode.parse({
      parentId: fourth.id,
      polygon: [
        [-1, -1],
        [7, -1],
        [7, 7],
        [-1, 7],
      ],
      elevation: 0,
      thickness: 0.2,
    })
    doc.transact(meta, (tx) => {
      tx.createNodes([fourth, covering].map((node) => ({ node })))
      for (const wall of walls)
        tx.updateNode(wall.id, {
          top: { target: levels[0]!.id, feature: 'elevation', offset: 8.95 },
        })
    })
    // Read just the base: the changed and covering levels need not be cached.
    const cache = new DocumentWallCache()
    const read = () => cache.read(doc.retainedView().nodes, [levels[0]!.id])
    const before = read()
    expect(before[0]!.top[0]).toBeCloseTo(8.8)
    const wallBefore = doc.get(walls[0]!.id)
    doc.transact(meta, (tx) =>
      tx.updateNode(levels[2]!.id, { [field]: field === 'height' ? 3.1 : 0.1 }),
    )
    expect(doc.get(walls[0]!.id)).toBe(wallBefore)
    const after = read()
    expect(after[0]!.top[0]).toBeCloseTo(8.9)
    expect(after[0]).not.toBe(before[0])
    expect(after[0]!.top).toEqual(roomWallInputs(doc.retainedView().nodes, levels[0]!.id)[0]!.top)
  },
)

test('interrupting an analytic rebuild cannot leave a stale level on restart', () => {
  const { doc, levels, walls } = multiLevelWallFixture()
  const ids = levels.map((level) => level.id)
  const cache = new DocumentWallCache()
  const read = () => cache.read(doc.retainedView().nodes, ids)
  const first = read()
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode(walls[0]!.id, { thickness: 0.4 }),
  )
  const build = cache.readSteps(doc.retainedView().nodes, ids)
  for (let i = 0; i < 4; i++) expect(build.next().done).toBe(false)
  build.return([])
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.updateNode(walls[1]!.id, { thickness: 0.6 }),
  )
  const latest = read()
  expect(latest).not.toEqual(first)
  expect(latest).toEqual(new DocumentWallCache().read(doc.retainedView().nodes, ids))
})
