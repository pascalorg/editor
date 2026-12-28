import { describe, expect, test } from 'bun:test'
import { fitRoofFootprint, LevelNode, resolveRoomRoofFootprint, WallNode } from '@pascal-app/core'
import { resolveRoofFootprintElevation } from './roof-plan'

describe('roof footprint sources', () => {
  test('fits a rotated rectangular room', () => {
    const target = fitRoofFootprint(
      'room-1',
      [
        [0, 0],
        [4, 4],
        [2, 6],
        [-2, 2],
      ],
      [],
    )

    expect(target?.rectangular).toBe(true)
    expect(target?.width).toBeCloseTo(Math.sqrt(32))
    expect(target?.depth).toBeCloseTo(Math.sqrt(8))
    expect(target?.center[0]).toBeCloseTo(1)
    expect(target?.center[1]).toBeCloseTo(3)
    expect(target?.rotation).toBeCloseTo(-Math.PI / 4)
  })

  test('marks curved and irregular rooms as non-rectangular', () => {
    const target = fitRoofFootprint(
      'room-2',
      [
        [0, 0],
        [4, 0],
        [4, 2],
        [2, 1],
        [0, 2],
      ],
      [],
    )
    expect(target?.rectangular).toBe(false)
  })

  test('keeps an L-shaped room available as straight-wall draw guides but not a room footprint', () => {
    const target = fitRoofFootprint(
      'room-l-shape',
      [
        [0, 0],
        [4, 0],
        [4, 2],
        [2, 2],
        [2, 4],
        [0, 4],
      ],
      [],
    )

    expect(target?.rectangular).toBe(false)
  })

  test('rejects curved and irregular rooms for rectangular-only roof footprints', () => {
    const walls = [
      WallNode.parse({ start: [0, 0], end: [4, 0] }),
      WallNode.parse({ start: [4, 0], end: [4, 2] }),
      WallNode.parse({ start: [4, 2], end: [2, 3] }),
      WallNode.parse({ start: [2, 3], end: [0, 2] }),
      WallNode.parse({ start: [0, 2], end: [0, 0] }),
    ]
    const level = LevelNode.parse({ children: walls.map((wall) => wall.id) })
    const nodes = Object.fromEntries([level, ...walls].map((node) => [node.id, node]))

    expect(resolveRoomRoofFootprint(level.id, nodes, [2, 1], { rectangularOnly: true })).toBeNull()
  })

  test('resolves the enclosed room beneath the pointer', () => {
    const walls = [
      WallNode.parse({ start: [0, 0], end: [4, 0] }),
      WallNode.parse({ start: [4, 0], end: [4, 3] }),
      WallNode.parse({ start: [4, 3], end: [0, 3] }),
      WallNode.parse({ start: [0, 3], end: [0, 0] }),
    ]
    const level = LevelNode.parse({ children: walls.map((wall) => wall.id) })
    const nodes = Object.fromEntries([level, ...walls].map((node) => [node.id, node]))

    const target = resolveRoomRoofFootprint(level.id, nodes, [2, 1])

    expect(target?.rectangular).toBe(true)
    expect(target?.wallIds).toHaveLength(4)
    expect(resolveRoomRoofFootprint(level.id, nodes, [8, 8])).toBeNull()
  })

  test('resolves a room on the level below the active roof level', () => {
    const walls = [
      WallNode.parse({ start: [0, 0], end: [4, 0] }),
      WallNode.parse({ start: [4, 0], end: [4, 3] }),
      WallNode.parse({ start: [4, 3], end: [0, 3] }),
      WallNode.parse({ start: [0, 3], end: [0, 0] }),
    ]
    const groundLevel = LevelNode.parse({
      children: walls.map((wall) => wall.id),
      level: 0,
    })
    const activeLevel = LevelNode.parse({ children: [], level: 1 })
    const nodes = Object.fromEntries(
      [groundLevel, activeLevel, ...walls].map((node) => [node.id, node]),
    )

    const target = resolveRoomRoofFootprint(activeLevel.id, nodes, [2, 1])

    expect(target?.wallIds).toHaveLength(4)
  })

  test('converts a lower-level room height into the active level frame', () => {
    const groundLevel = LevelNode.parse({ children: [], height: 3, level: 0 })
    const activeLevel = LevelNode.parse({ children: [], height: 3, level: 1 })
    const wall = WallNode.parse({
      parentId: groundLevel.id,
      start: [0, 0],
      end: [4, 0],
      height: 3,
    })
    const nodes = Object.fromEntries(
      [groundLevel, activeLevel, wall].map((node) => [node.id, node]),
    )
    const target = fitRoofFootprint(
      'room-ground',
      [
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ],
      [wall.id],
    )

    expect(target && resolveRoofFootprintElevation(activeLevel.id, target, nodes)).toBe(0)
  })

  test("a railing's top never sets its roof's height", () => {
    const level = LevelNode.parse({ id: 'level_porch', level: 0, children: ['wall_rail1'] })
    const railing = WallNode.parse({
      id: 'wall_rail1',
      parentId: level.id,
      start: [2, -2.5],
      end: [8, -2.5],
      wallType: 'railing',
      height: 0.9,
    })
    const nodes = { [level.id]: level, [railing.id]: railing }
    const target = fitRoofFootprint(
      'deck',
      [
        [2, 0],
        [2, -2.5],
        [8, -2.5],
        [8, 0],
      ],
      ['wall_rail1' as WallNode['id']],
    )!
    expect(resolveRoofFootprintElevation(level.id, target, nodes)).toBe(0)
  })
})
