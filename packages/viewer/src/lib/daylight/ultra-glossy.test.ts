import { expect, test } from 'bun:test'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { ULTRA_GLOSSY_WGSL } from './ultra-glossy'

const { tracedReflection, glossyShare } = compileWgsl(ULTRA_GLOSSY_WGSL, {})
const GLEAM = [2, 1.4, 0.6]
const reflect = (hit: number[], coverage: number, room = GLEAM): number[] =>
  tracedReflection!(room, hit, coverage)

test('a hit the light cache left dark takes nothing off the highlight of a lamp', () => {
  // Brass taps are boxes in the distance field: their own cone starts in unlit voxels.
  for (const coverage of [0.3, 1]) expect(reflect([0, 0, 0], coverage)).toEqual(GLEAM)
})

test('a lit surface replaces the part of the room reflection it covers', () => {
  const wall = [0.4, 0.4, 0.3]
  const dim = [0.2, 0.2, 0.2]
  reflect(wall, 1, dim).forEach((value, i) => {
    expect(value).toBeCloseTo(wall[i]!, 10)
  })
  expect(reflect([0.2, 0.2, 0.2], 0.5, dim)[0]).toBeCloseTo(0.3, 10)
})

test('what a dim hit hides keeps the hue, grows with the hit and never goes below it', () => {
  let last = Number.POSITIVE_INFINITY
  for (const level of [0, 0.05, 0.2, 0.5, 1, 3]) {
    const left = reflect([level, level, level], 1).map((value) => value - level)
    expect(Math.min(...left)).toBeGreaterThanOrEqual(-1e-10)
    expect(left[0]!).toBeLessThanOrEqual(last)
    last = left[0]!
    if (left[0]! > 1e-6) expect(left[1]! / left[0]!).toBeCloseTo(0.7, 10)
  }
  expect(last).toBeCloseTo(0, 10)
})

test('only a glaze indoors takes the whole traced reflection', () => {
  expect(glossyShare!(0.16, 0)).toBeCloseTo(0.78, 10)
  expect(glossyShare!(0.16, 1)).toBeCloseTo(1, 10)
  // Satin, indoors or out, keeps what it had; matte takes none.
  for (const indoors of [0, 1]) {
    expect(glossyShare!(0.52, indoors)).toBeCloseTo(0.78, 10)
    expect(glossyShare!(0.8, indoors)).toBe(0)
  }
})
