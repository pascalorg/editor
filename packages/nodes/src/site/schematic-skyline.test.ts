import { expect, test } from 'bun:test'
import { addCrowns, blockIndices, type SchematicBlocks, writePlan } from './schematic-skyline'

/** Blocks of the given heights in a row, turned a quarter of a right angle from the axes. */
function city(heights: number[]): SchematicBlocks {
  const blocks: SchematicBlocks = {
    positions: [],
    colors: [],
    facade: [],
    plan: [],
    rise: [],
    indices: [],
  }
  const [c, s] = [Math.cos(0.39), Math.sin(0.39)]
  heights.forEach((heightM, slot) => {
    const base = slot * 8
    writePlan(blocks, base, { w: 12, l: 9, foot: -3, heightM, seed: ((slot + 1) * 0.618) % 1 })
    for (let i = 0; i < 8; i++) {
      const [u, v, y] = blocks.plan.slice((base + i) * 4, (base + i) * 4 + 3) as [
        number,
        number,
        number,
      ]
      blocks.positions.push(slot * 60 + u * c - v * s, y, 900 + u * s + v * c)
      blocks.colors.push(0.7, 0.7, 0.7)
      blocks.facade.push(0, i < 4 ? heightM / 3.4 : 0, 1)
    }
    blocks.indices.push(...blockIndices(base))
  })
  addCrowns(blocks)
  return blocks
}

const point = ({ positions, rise }: SchematicBlocks, i: number, raised: number) =>
  [0, 1, 2].map((k) => positions[i * 3 + k]! + rise[i * 4 + k]! * raised)

test('crowns draw nothing until the Ultra look raises them', () => {
  const blocks = city([120, 60, 30])
  for (let at = 3 * 30; at < blocks.indices.length; at += 3) {
    const [a, b, c] = blocks.indices.slice(at, at + 3).map((i) => point(blocks, i, 0))
    expect(b).toEqual(a!)
    expect(c).toEqual(a!)
  }
  for (let i = 0; i < 24; i++) expect(blocks.rise.slice(i * 4, i * 4 + 3)).toEqual([0, 0, 0])
})

test('a tower gets a lantern, the tallest a mast on top of it, a low roof nothing', () => {
  const crowns = (heightM: number) => city([heightM]).positions.length / 24 - 1
  expect([30, 45, 60, 84, 120].map(crowns)).toEqual([0, 0, 1, 1, 2])

  const blocks = city([120])
  const heights = (box: number) =>
    Array.from({ length: 8 }, (_, i) => point(blocks, box * 8 + i, 1)[1]!)
  const [lantern, mast] = [heights(1), heights(2)]
  expect(Math.min(...lantern)).toBe(120)
  expect(Math.min(...mast)).toBeCloseTo(Math.max(...lantern), 6)
  expect(Math.max(...mast)).toBeGreaterThan(135)
})

test('a crown stands inside the roof below it, whichever way the street runs', () => {
  const blocks = city(Array.from({ length: 24 }, () => 130))
  const [c, s] = [Math.cos(0.39), Math.sin(0.39)]
  for (let i = 24 * 8; i < blocks.positions.length / 3; i++) {
    const [x, , z] = point(blocks, i, 1) as [number, number, number]
    const slot = Math.round(blocks.positions[i * 3]! / 60)
    const [dx, dz] = [x - slot * 60, z - 900]
    expect(Math.abs(dx * c + dz * s)).toBeLessThan(12)
    expect(Math.abs(dz * c - dx * s)).toBeLessThan(9)
  }
})

test('every corner of a building and of its crown carries the same height and seed', () => {
  const blocks = city([120, 90])
  const names = new Map<number, Set<number>>()
  for (let i = 0; i < blocks.plan.length / 4; i++) {
    const [height, seed] = [blocks.plan[i * 4 + 3]!, blocks.rise[i * 4 + 3]!]
    names.set(height, (names.get(height) ?? new Set()).add(seed))
  }
  expect([...names.values()].map((seeds) => seeds.size)).toEqual([1, 1])
})

test('crowns stop at the triangle budget, and the tallest towers have theirs first', () => {
  const heights = Array.from({ length: 1190 }, (_, i) => 50 + (i % 100))
  const blocks = city(heights)
  expect(blocks.indices.length / 3).toBe(12000)
  expect(blocks.plan[1190 * 8 * 4 + 3]).toBe(149)
})
