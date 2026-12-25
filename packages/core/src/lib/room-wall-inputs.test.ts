import { expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  DoorNode,
  GeometryArtifactManifest,
  ItemNode,
  LevelNode,
  SlabNode,
  WallNode,
  WindowNode,
  ZoneNode,
} from '../schema'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import * as footprint from '../systems/wall/wall-footprint'
import * as joined from '../systems/wall/wall-joins'
import { deriveWallLinks } from '../systems/wall/wall-joins'
import {
  roomWallInputSteps,
  roomWallInputs,
  roomWallStation,
  usesDocumentRoomGeometry,
} from './room-wall-inputs'

test.each(['catalog', 'script', 'cutout', 'mounted', 'wall', 'slab', 'ceiling'] as const)(
  'hosted %s item selects the document path only when it does not cut its wall',
  (variant) => {
    const level = LevelNode.parse({ id: 'level_items' })
    const wall = WallNode.parse({
      id: 'wall_items',
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      children: ['item_hosted'],
    })
    const item = ItemNode.parse({
      id: 'item_hosted',
      parentId: wall.id,
      asset: { id: 'art', category: 'art', name: 'Art', thumbnail: '', src: '/art.glb' },
      source:
        variant === 'catalog'
          ? undefined
          : {
              kind: 'script',
              script: 'b'.repeat(64),
              artifact: 'a'.repeat(64),
              manifest: GeometryArtifactManifest.parse({
                bounds: { min: [-0.5, -0.5, -0.1], max: [0.5, 0.5, 0.1] },
                triangles: 12,
                cutout: variant === 'cutout',
                cutters: ['mounted', 'wall', 'slab', 'ceiling'].includes(variant)
                  ? [
                      {
                        host: variant,
                        polygon: [
                          [-0.5, -0.1],
                          [0.5, -0.1],
                          [0.5, 0.1],
                          [-0.5, 0.1],
                        ],
                        minY: -0.5,
                        maxY: 0.5,
                      },
                    ]
                  : undefined,
              }),
            },
    })
    const nodes = Object.fromEntries([level, wall, item].map((node) => [node.id, node]))
    const document = !['cutout', 'mounted', 'wall'].includes(variant)
    expect(usesDocumentRoomGeometry(wall, nodes)).toBe(document)
    expect(roomWallInputs(nodes, level.id)).toHaveLength(document ? 1 : 0)
  },
)

test('a large level can pause while preparing analytic wall inputs', () => {
  const walls = Array.from({ length: 96 }, (_, i) =>
    WallNode.parse({
      id: `wall_pause${i}`,
      parentId: 'level_pause',
      start: [0, i],
      end: [4, i],
    }),
  )
  const level = LevelNode.parse({ id: 'level_pause', children: walls.map((wall) => wall.id) })
  const nodes = Object.fromEntries([level, ...walls].map((node) => [node.id, node]))
  const steps = roomWallInputSteps(nodes, level.id)
  let count = 0
  let result = steps.next()
  while (!result.done) {
    count++
    result = steps.next()
  }
  expect(count).toBeGreaterThanOrEqual(walls.length)
  expect(result.value).toHaveLength(walls.length)
  expect(result.value).toEqual(roomWallInputs(nodes, level.id))
})

test('room walls use mitered document footprints, assembled levels and opening cuts', () => {
  const building = BuildingNode.parse({
    id: 'building_room',
    position: [10, 2, 20],
    rotation: [0, Math.PI / 2, 0],
    children: ['level_room'],
  })
  const level = LevelNode.parse({
    id: 'level_room',
    parentId: building.id,
    children: ['wall_room'],
  })
  const wall = WallNode.parse({
    id: 'wall_room',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    height: 3,
    children: ['door_room'],
  })
  const door = DoorNode.parse({
    id: 'door_room',
    parentId: wall.id,
    position: [2, 1, 0],
    width: 1,
    height: 2,
  })
  const nodes = Object.fromEntries([building, level, wall, door].map((node) => [node.id, node]))
  const input = roomWallInputs(nodes, level.id)[0]!
  expect(input.footprint).toHaveLength(4)
  expect(input.top).toEqual([5, 5])
  expect(input.openings).toMatchObject([
    { t0: 0.375, t1: 0.625, sill: 2 + Math.fround(-0.02), head: 4 },
  ])
  expect(roomWallStation(input, 10, 18)).toBeCloseTo(0.5)
  expect(roomWallStation(input, 10, 15.8)).toBeCloseTo(1.05)
  const changed = roomWallInputs({ ...nodes, [door.id]: { ...door, width: 2 } }, level.id)[0]!
  expect(changed.revision).not.toBe(input.revision)
  expect(changed.openings[0]!.t0).toBe(0.25)
})

test('an opening-only revision reuses miters while updating its cut', () => {
  const level = LevelNode.parse({ id: 'level_scoped' })
  const wall = WallNode.parse({
    id: 'wall_scoped',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    height: 3,
    children: ['door_scoped'],
  })
  const door = DoorNode.parse({
    id: 'door_scoped',
    parentId: wall.id,
    position: [2, 1, 0],
    width: 1,
    height: 2,
  })
  const nodes = Object.fromEntries([level, wall, door].map((node) => [node.id, node]))
  const initial = roomWallInputs(nodes, level.id)
  const miters = spyOn(joined, 'calculateWallMiters')
  try {
    const changed = roomWallInputs({ ...nodes, [door.id]: { ...door, width: 1.5 } }, level.id)
    expect(changed[0]!.openings[0]!.t0).toBe(0.3125)
    expect(changed).not.toBe(initial)
    expect(miters).not.toHaveBeenCalled()
  } finally {
    miters.mockRestore()
  }
})

test.each(['frontSide', 'backSide'] as const)(
  'a %s flip updates the three-way corner footprint',
  (side) => {
    const level = LevelNode.parse({ id: `level_corner_${side}` })
    const walls = [
      WallNode.parse({
        id: 'wall_left',
        parentId: level.id,
        start: [-3, 0],
        end: [0, 0],
        thickness: 0.18,
      }),
      WallNode.parse({
        id: 'wall_down',
        parentId: level.id,
        start: [0, 0],
        end: [0, 3],
        thickness: 0.18,
      }),
      WallNode.parse({
        id: 'wall_partition',
        parentId: level.id,
        start: [0, 0],
        end: [3, 0],
        thickness: 0.11,
      }),
    ]
    const rows = deriveWallLinks(walls)
    for (const w of walls) w.links = rows.get(w.id)!
    const nodes = Object.fromEntries([level, ...walls].map((node) => [node.id, node]))
    const before = roomWallInputs(nodes, level.id).find((wall) => wall.id === 'wall_partition')!
    // Headless callers can update a record in place; the miter key must still invalidate.
    for (const wall of walls.slice(0, 2)) wall[side] = 'exterior'
    const after = roomWallInputs(nodes, level.id).find((wall) => wall.id === 'wall_partition')!
    const expected = footprint.getWallPlanFootprint(
      walls[2]!,
      footprint.calculateLevelMiters(walls),
    )
    expect(after.footprint).not.toEqual(before.footprint)
    expect(after.footprint).toEqual(expected.map(({ x, y }) => [Math.fround(x), Math.fround(y)]))
    expect(Math.min(...after.footprint.map(([x]) => x))).toBeCloseTo(0.09)
  },
)

test('a document wall requires a level parent', () => {
  const wall = WallNode.parse({
    id: 'wall_orphan',
    parentId: 'building_orphan',
    start: [0, 0],
    end: [4, 0],
  })
  const building = BuildingNode.parse({ id: 'building_orphan' })
  expect(usesDocumentRoomGeometry(wall, {})).toBe(false)
  expect(usesDocumentRoomGeometry(wall, { [building.id]: building })).toBe(false)
})

test('dependency capture and room inputs share one miter solution', () => {
  const level = LevelNode.parse({ id: 'level_shared_miters' })
  const wall = WallNode.parse({ id: 'wall_shared', parentId: level.id, start: [0, 0], end: [4, 0] })
  const nodes = { [level.id]: level, [wall.id]: wall }
  const calculate = spyOn(joined, 'calculateWallMiters')
  try {
    getCachedLevelMiters(level.id, [wall])
    const before = roomWallInputs(nodes, level.id)
    expect(before).toHaveLength(1)
    expect(calculate).toHaveBeenCalledTimes(1)
    const changed = { ...wall, thickness: 0.4 }
    getCachedLevelMiters(level.id, [changed])
    expect(roomWallInputs({ ...nodes, [wall.id]: changed }, level.id)[0]!.footprint).not.toEqual(
      before[0]!.footprint,
    )
    expect(calculate).toHaveBeenCalledTimes(2)
  } finally {
    calculate.mockRestore()
  }
})

test('miter cache revisions detect a mutated wall in the same array', () => {
  const walls = [
    WallNode.parse({ id: 'wall_mutable_a', start: [0, 0], end: [4, 0] }),
    WallNode.parse({ id: 'wall_mutable_b', start: [4, 0], end: [4, 4] }),
  ]
  const rows = deriveWallLinks(walls)
  for (const w of walls) w.links = rows.get(w.id)!
  const first = getCachedLevelMiters('level_mutable', walls)
  const before = footprint.getWallPlanFootprint(walls[1]!, first)
  const serialize = spyOn(JSON, 'stringify')
  try {
    const same = getCachedLevelMiters('level_mutable', walls)
    expect(serialize).not.toHaveBeenCalled()
    expect(same).toBe(first)
  } finally {
    serialize.mockRestore()
  }
  walls[0]!.thickness = 0.6
  const next = getCachedLevelMiters('level_mutable', walls)
  const after = footprint.getWallPlanFootprint(walls[1]!, next)
  expect(after).not.toEqual(before)
  expect(after).toEqual(
    footprint.getWallPlanFootprint(walls[1]!, footprint.calculateLevelMiters(walls)),
  )
  expect(getCachedLevelMiters('level_mutable', walls)).toBe(next)
})

test.each(['ordinary', 'doorCloser', 'garage-rollup', 'skirting', 'curved'] as const)(
  '%s walls and all their hosted openings select the same room input path',
  (variant) => {
    const level = LevelNode.parse({ id: 'level_group' })
    const wall = WallNode.parse({
      id: 'wall_group',
      parentId: level.id,
      start: [0, 0],
      end: [8, 0],
      children: ['door_group', 'window_group'],
      skirting: variant === 'skirting' ? { enabled: true } : undefined,
      curveOffset: variant === 'curved' ? 0.7 : 0,
    })
    const door = DoorNode.parse({
      id: 'door_group',
      parentId: wall.id,
      position: [2, 1.05, 0],
      doorCloser: variant === 'doorCloser',
      doorType: variant === 'garage-rollup' ? variant : 'hinged',
    })
    const window = WindowNode.parse({
      id: 'window_group',
      parentId: wall.id,
      position: [5, 1.5, 0],
    })
    const nodes = Object.fromEntries([level, wall, door, window].map((node) => [node.id, node]))
    for (const node of [wall, door, window])
      expect(usesDocumentRoomGeometry(node, nodes)).toBe(variant === 'ordinary')
    expect(roomWallInputs(nodes, level.id)).toHaveLength(variant === 'ordinary' ? 1 : 0)
  },
)

test.each([0.35, 1.6])('empty body sections stop at a %s m wall top', (height) => {
  const level = LevelNode.parse({ id: 'level_empty_body', height })
  const wall = WallNode.parse({
    id: 'wall_empty_body',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    height,
    supportOffset: height,
  })
  const slab = SlabNode.parse({
    id: 'slab_empty_body',
    parentId: level.id,
    elevation: 0,
    thickness: 0.1,
    polygon: [
      [-1, -1],
      [5, -1],
      [5, 1],
      [-1, 1],
    ],
  })
  const nodes = Object.fromEntries([level, wall, slab].map((node) => [node.id, node]))
  const input = roomWallInputs(nodes, level.id)[0]!
  expect(input.bodySections.every((section) => section.bottom < Math.max(...input.top))).toBe(true)
  expect(input.bodySections.every((section) => section.footprints.length === 0)).toBe(true)
  expect(input.mapFootprints).toEqual([])
})

test('a raised doorway reaching the top projects no lintel or sill', () => {
  const level = LevelNode.parse({ id: 'level_no_lintel' })
  const wall = WallNode.parse({
    id: 'wall_no_lintel',
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    height: 2.4,
    children: ['door_no_lintel'],
  })
  const zone = ZoneNode.parse({
    id: 'zone_no_lintel',
    parentId: level.id,
    name: 'Room',
    spaceRole: 'room',
    floor: { elevation: 0.36 },
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
  })
  const slab = SlabNode.parse({
    id: 'slab_no_lintel',
    parentId: level.id,
    boundary: 'auto',
    plateRole: 'base',
    zoneIds: [zone.id],
    elevation: 0.36,
    thickness: 0.1,
    polygon: [
      [-0.1, -0.1],
      [4.1, -0.1],
      [4.1, 4.1],
      [-0.1, 4.1],
    ],
  })
  const door = DoorNode.parse({
    id: 'door_no_lintel',
    parentId: wall.id,
    position: [2, 1.2, 0],
    height: 2.4,
    width: 1,
  })
  const nodes = Object.fromEntries([level, wall, zone, slab, door].map((node) => [node.id, node]))
  const input = roomWallInputs(nodes, level.id)[0]!
  expect(input.openings[0]!.head).toBe(input.top[0])
  expect(input.mapFootprints).toHaveLength(2)
  expect(
    input.mapFootprints.every(
      (ring) => ring.every(([x]) => x <= 1.5) || ring.every(([x]) => x >= 2.5),
    ),
  ).toBe(true)
})

test('an opening without a host wall keeps the mesh path', () => {
  const door = DoorNode.parse({ position: [1, 0, 0], width: 0.9, height: 2.1 })
  const window = WindowNode.parse({ position: [1, 1, 0], width: 1, height: 1 })
  expect(usesDocumentRoomGeometry(door, { [door.id]: door })).toBe(false)
  expect(usesDocumentRoomGeometry(window, { [window.id]: window })).toBe(false)
})
