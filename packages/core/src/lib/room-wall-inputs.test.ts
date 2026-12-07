import { expect, spyOn, test } from 'bun:test'
import { BuildingNode, DoorNode, LevelNode, WallNode, WindowNode } from '../schema'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import * as footprint from '../systems/wall/wall-footprint'
import { roomWallInputs, roomWallStation, usesDocumentRoomGeometry } from './room-wall-inputs'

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
  expect(input.openings).toMatchObject([{ t0: 0.375, t1: 0.625, sill: 2, head: 4 }])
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
  const miters = spyOn(footprint, 'calculateLevelMiters')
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
  const calculate = spyOn(footprint, 'calculateLevelMiters')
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
  const first = getCachedLevelMiters('level_mutable', walls)
  const before = footprint.getWallPlanFootprint(walls[1]!, first)
  expect(getCachedLevelMiters('level_mutable', walls)).toBe(first)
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
