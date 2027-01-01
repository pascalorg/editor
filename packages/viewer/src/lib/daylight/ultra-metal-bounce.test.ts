import { expect, test } from 'bun:test'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { makeInjectKernel } from './ultra-sdf-kernels'
import { CELL_NEAR, GRID_NEAR } from './ultra-sdf-scene'

const lum = ([r, g, b]: number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
const times = (a: number[], b: number[]) => a.map((v, i) => v * b[i]!)
const { inject } = compileWgsl(
  (makeInjectKernel(CELL_NEAR, GRID_NEAR, false) as unknown as { code: string }).code,
  { inverseSqrt: (v: number) => 1 / Math.sqrt(v) } as never,
)

const columns = (rows: number[][]) => {
  const list = [0, 1, 2, 3].map((c) => rows.map((row) => row[c]!))
  return Object.assign([...list], { columns: list })
}
const scale = (z: number) =>
  columns([
    [0.25, 0, 0, 0],
    [0, 0.25, 0, 0],
    [0, 0, z, 0],
    [0, 0, 0, 1],
  ])
const identity = columns([0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => Number(i === j))))
const unscale = columns([
  [4, 0, 0, 0],
  [0, 4, 0, 0],
  [0, 0, -10, 0],
  [0, 0, 0, 1],
])

/** A wall that faces the camera, 0.1 m behind the centre of the voxels in front of it. */
const cell = GRID_NEAR.map((size) => size / 2)
const front = 0.5 * CELL_NEAR
const plane = front - 0.1
const screen = (value: number[] | number) => ({ size: [8, 8], load: () => value as number[] })

/** The light the voxel takes from the screen: the wall shows `beauty` and stores `stored`. */
function injected(beauty: number[], stored: number[], f0: number[]) {
  const field = {
    size: [...GRID_NEAR],
    load: ([, , z]: number[]) => [0.5, 0.5, 0.5, (z! + 0.5 - GRID_NEAR[2] / 2) * CELL_NEAR - plane],
  }
  return (
    inject!(
      cell,
      field,
      null,
      null,
      0,
      0,
      [0, 1, 0],
      [0, 0, 0],
      [0, 0, 0],
      identity,
      scale(-0.1),
      unscale,
      identity,
      screen(-0.1 * plane),
      screen([...beauty, 1]),
      screen([0.5, 0.5, 1, 1]),
      screen([...stored, 0.4]),
      screen([0, lum(f0), 0, 0]),
      null,
    ) as number[]
  ).slice(0, 3)
}

test('a metal gives the room no diffuse light, whatever the colour of what it mirrors', () => {
  for (const f0 of [
    [1, 0.77, 0.34],
    [0.674, 0.56, 0.316],
    [0.55, 0.55, 0.55],
  ])
    for (const light of [
      [1, 0.72, 0.42],
      [0.45, 0.65, 1],
      [0.2, 1, 0.4],
    ]) {
      const drawn = times(light, f0)
      const stored = f0.map((v) => (v * lum(drawn)) / lum(f0))
      for (const channel of injected(drawn, stored, f0)) expect(channel).toBeCloseTo(0, 10)
    }
})

test('a tile gives the room all it shows but its reflection', () => {
  const diffuse = [0.15, 0.35, 0.2]
  const reflection = [0.04, 0.05, 0.09]
  const given = injected(
    diffuse.map((v, i) => v + reflection[i]!),
    reflection,
    [0.04, 0.04, 0.04],
  )
  expect(given[1]!).toBeGreaterThan(0.1)
  for (const [i, v] of given.entries())
    expect(v / given[1]!).toBeCloseTo(diffuse[i]! / diffuse[1]!, 6)
})
