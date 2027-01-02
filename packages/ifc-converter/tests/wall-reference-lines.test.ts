import { describe, expect, test } from 'bun:test'
import { WallNode } from '@pascal-app/core'
import { applyWallReferenceLines } from '../src/room-first'

type Point = [number, number]
const wall = (id: string, start: Point, end: Point, thickness = 0.1) =>
  WallNode.parse({ id: `wall_${id}`, parentId: 'level_1', start, end, thickness })

const apply = (walls: WallNode[], sides: [string, Point][]) => {
  const nodes = Object.fromEntries(walls.map((w) => [w.id, w]))
  applyWallReferenceLines(nodes as any, new Map(sides.map(([id, s]) => [`wall_${id}`, s])) as any)
  return walls
}

describe('walls moved to their reference lines', () => {
  test('a wall drawn over part of another keeps its ends', () => {
    const [long, short] = apply(
      [wall('long', [0, 0], [10, 0]), wall('short', [4, 0], [12, 0]), wall('far', [0, 5], [10, 5])],
      [['far', [0, 1]]],
    )
    expect([...long!.start, ...long!.end]).toEqual([0, 0, 10, 0])
    expect([...short!.start, ...short!.end]).toEqual([4, 0, 12, 0])
  })

  test('walls a hair off parallel do not meet kilometres away', () => {
    const walls = apply(
      [wall('a', [0, 0], [10, 0]), wall('b', [10, 0], [20, 0.0001]), wall('far', [0, 5], [10, 5])],
      [
        ['a', [0, 1]],
        ['far', [0, 1]],
      ],
    )
    for (const v of walls.flatMap((w) => [...w.start, ...w.end]))
      expect(Math.abs(v)).toBeLessThan(21)
  })

  test('a corner still meets where the two lines cross', () => {
    const [a, b] = apply(
      [wall('a', [0, 0], [10, 0]), wall('b', [10, 0], [10, 8])],
      [
        ['a', [0, 1]],
        ['b', [1, 0]],
      ],
    )
    expect(a!.end[0]).toBeCloseTo(b!.start[0], 9)
    expect(a!.end[1]).toBeCloseTo(b!.start[1], 9)
    expect(a!.end[0]).not.toBe(10)
  })
})
