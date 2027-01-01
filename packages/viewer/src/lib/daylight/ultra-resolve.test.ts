import { expect, test } from 'bun:test'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { resolveWgsl } from './ultra-resolve'
import { SVGF_ATROUS_WGSL } from './ultra-svgf'

const { svgfATrous } = compileWgsl(SVGF_ATROUS_WGSL)
const { ultraResolve } = compileWgsl(resolveWgsl(false))

const FULL = 32
const HALF = FULL / 2
type Surface = { spec: number[]; diffuse: number[] }
const BRASS: Surface = { spec: [1, 0.8, 0.3], diffuse: [0, 0, 0] }
const TILE: Surface = { spec: [0.04, 0.04, 0.05], diffuse: [0.15, 0.35, 0.2] }

const image = (size: number, at: (x: number, y: number) => number[] | number) => ({
  size: [size, size],
  load: ([x, y]: number[]) => at(x!, y!) as number[],
})
const identity = {
  columns: [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => Number(i === j))),
}

/** One flat wall, whose surface is `at(x)` across, with `delta` traced on it at half resolution. */
function filter(
  at: (x: number) => Surface,
  delta: (surface: Surface) => number[],
  level: (x: number) => number = () => 1,
) {
  const normal = image(FULL, () => [0.5, 0.5, 1, 1])
  const reflection = image(FULL, (x) => [...at(x).spec, 0.25])
  const beauty = image(FULL, (x) => {
    const { spec, diffuse } = at(x)
    return [...spec.map((value, i) => value + diffuse[i]!), 1]
  })
  const uv = (x: number, y: number, size: number) => [(x + 0.5) / size, (y + 0.5) / size]
  const traced = image(HALF, (x) => [...delta(at(x * 2 + 1)), 0.5])
  const smooth = image(HALF, (x, y) => svgfATrous!(uv(x, y, HALF), traced, normal, reflection))
  const depth = image(FULL, () => 0.5)
  const shade = image(HALF, (x) => [0, 0, 0, level(x)])
  return (x: number): number[] =>
    ultraResolve!(uv(x, 16, FULL), smooth, normal, depth, beauty, reflection, shade, identity)
}

test('brass that loses its reflection takes none of the light of the tile beside it', () => {
  const at = (x: number) => (x < 16 ? BRASS : TILE)
  const resolved = filter(at, ({ spec }) => (at(0).spec === spec ? spec.map((v) => -v) : [0, 0, 0]))
  // Deep in the brass the whole reflection still goes.
  resolved(4).forEach((value, i) => {
    expect(value).toBeCloseTo(-BRASS.spec[i]!, 5)
  })
  for (let x = 16; x < FULL; x++)
    resolved(x).forEach((value, i) => {
      expect(-value).toBeLessThanOrEqual(TILE.spec[i]! + 0.02)
    })
})

test('a surface with one reflection across keeps the trace as it is', () => {
  for (const delta of [
    [-0.03, -0.02, -0.04],
    [0.2, 0.1, 0.05],
  ])
    filter(
      () => TILE,
      () => delta,
    )(16).forEach((value, i) => {
      expect(value).toBeCloseTo(delta[i]!, 10)
    })
})

test('light the trace adds crosses to a duller surface as before', () => {
  const at = (x: number) => (x < 16 ? BRASS : TILE)
  const resolved = filter(at, () => [0.2, 0.2, 0.2])
  for (const x of [8, 15, 16, 24])
    for (const value of resolved(x)) expect(value).toBeCloseTo(0.2, 10)
})

test('shade takes the same share of a dark tile and of the pale joint beside it', () => {
  const JOINT: Surface = { spec: [0.04, 0.04, 0.05], diffuse: [0.6, 0.55, 0.5] }
  const at = (x: number) => (x % 8 === 0 ? JOINT : TILE)
  const resolved = filter(
    at,
    () => [0, 0, 0],
    () => 0.25,
  )
  for (const x of [8, 9, 12, 16, 17])
    resolved(x).forEach((value, i) => {
      expect(value).toBeCloseTo(-0.75 * at(x).diffuse[i]!, 6)
    })
})

test('shade leaves reflections and what glows by itself alone', () => {
  const LAMP: Surface = { spec: [0.04, 0.04, 0.04], diffuse: [6, 5, 3] }
  for (const surface of [BRASS, LAMP])
    for (const value of filter(
      () => surface,
      () => [0, 0, 0],
      () => 0.25,
    )(16))
      expect(value).toBeCloseTo(0, 10)
})
