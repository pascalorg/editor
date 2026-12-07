// @ts-expect-error — Bun is the test runner, not a production dependency.
import { expect, test } from 'bun:test'
import {
  BuildingNode,
  CeilingNode,
  DoorNode,
  getWallTop,
  LevelNode,
  roomWallInputs,
  SceneDocument,
  SlabNode,
  WallNode,
  wallSupportForNodes,
  ZoneNode,
} from '@pascal-app/core'
import { Box3, Vector3 } from 'three'
import { DocumentWallCache } from './document-wall-cache'
import { DocumentWallGrid, documentWallFootprints } from './document-walls'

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
  const footprints = documentWallFootprints(before)
  document.transact(meta, (tx) => tx.updateNode(door.id, { width: 1.5 }))
  const after = read()
  expect(after[0]!.openings[0]!.t0).toBe(0.3125)
  expect(after[0]).not.toBe(before[0])
  expect(after[1]).toBe(before[1])
  expect(documentWallFootprints(after)[1]).toBe(footprints[1])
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
  const grid = new DocumentWallGrid(input)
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
