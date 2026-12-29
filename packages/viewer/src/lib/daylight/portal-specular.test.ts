import { expect, test } from 'bun:test'
import { DataUtils, Vector3 } from 'three'
import { type CpuTexture, compileWgsl } from './__tests__/wgsl-cpu'
import { getSharedLtcTextures, ULTRA_LTC_PORTAL_WGSL } from './ultra-ltc'
import { makeBakeBoxesKernel } from './ultra-sdf-kernels'
import { CELL_FAR, GRID_FAR } from './ultra-sdf-scene'

type Box = { centre: number[]; half: number[] }

const kernel = makeBakeBoxesKernel(CELL_FAR, GRID_FAR) as unknown as { code: string }
const { bakeBoxes } = compileWgsl(kernel.code)
const { evaluatePortalSpecularLtc } = compileWgsl(ULTRA_LTC_PORTAL_WGSL)

/** The far cascade of these boxes, baked by the production kernel a voxel at a time. */
function cascade(boxes: Box[]): CpuTexture {
  const rows = boxes.map(({ centre, half }) => [
    [...centre, 1],
    [...half, 0],
    [0.5, 0.5, 0.5, 1],
  ])
  const table = { load: ([x, y]: number[]) => rows[y!]![x!]! }
  const voxels = new Map<string, number[]>()
  const voxel = (id: number[]) => {
    const key = id.join()
    let value = voxels.get(key)
    if (!value) {
      value = bakeBoxes!(id, table, rows.length) as number[]
      voxels.set(key, value)
    }
    return value
  }
  return {
    sample(coord) {
      const p = coord.map((v, i) => v * GRID_FAR[i]! - 0.5)
      const low = p.map(Math.floor)
      const out = [0, 0, 0, 0]
      for (let corner = 0; corner < 8; corner++) {
        let weight = 1
        const id = low.map((v, i) => {
          const high = (corner >> i) & 1
          const f = p[i]! - v
          weight *= high ? f : 1 - f
          return Math.min(Math.max(v + high, 0), GRID_FAR[i]! - 1)
        })
        if (weight > 0) for (const [i, v] of voxel(id).entries()) out[i]! += v * weight
      }
      return out
    },
  }
}

function halfFloatTexture(image: { data: ArrayLike<number>; width: number; height: number }) {
  const at = (x: number, y: number, c: number) =>
    DataUtils.fromHalfFloat(image.data[(y * image.width + x) * 4 + c]!)
  return {
    sample([u, v]: number[]) {
      const x = Math.min(Math.max(u! * image.width - 0.5, 0), image.width - 1.001)
      const y = Math.min(Math.max(v! * image.height - 0.5, 0), image.height - 1.001)
      const [i, j] = [Math.floor(x), Math.floor(y)]
      const [f, g] = [x - i, y - j]
      return [0, 1, 2, 3].map(
        (c) =>
          (at(i, j, c) * (1 - f) + at(i + 1, j, c) * f) * (1 - g) +
          (at(i, j + 1, c) * (1 - f) + at(i + 1, j + 1, c) * f) * g,
      )
    },
  }
}
const { ltc1, ltc2 } = getSharedLtcTextures()
const [lut1, lut2] = [ltc1, ltc2].map((lut) => halfFloatTexture(lut.image as never))

const SKY = [2, 2.4, 3]
const HAZE = [1, 1, 1]
const WALL = 0.06

/**
 * A 4 × 3 × 5 m bathroom. The window is in the wall at z = 0, 0.6 m from the tiled wall at x = 0.
 * Another room lies behind the partition at x = 4.
 */
const room: Box[] = [
  { centre: [2, -0.1, 2.5], half: [6, 0.1, 3] },
  { centre: [2, 3.1, 2.5], half: [6, 0.1, 3] },
  { centre: [-WALL, 1.5, 2.5], half: [WALL, 1.5, 2.5] },
  { centre: [4 + WALL, 1.5, 2.5], half: [WALL, 1.5, 2.5] },
  { centre: [2, 1.5, 5 + WALL], half: [6, 1.5, WALL] },
  // The window wall: beside, below and above an opening of 1.4 × 1.5 m centred on (1.3, 1.5).
  { centre: [0.3, 1.5, 0], half: [0.3, 1.5, 0.12] },
  { centre: [5, 1.5, 0], half: [3, 1.5, 0.12] },
  { centre: [1.3, 0.375, 0], half: [0.7, 0.375, 0.12] },
  { centre: [1.3, 2.625, 0], half: [0.7, 0.375, 0.12] },
]
const window = [
  [1.3, 1.5, 0, 0.7],
  [0, 0, 1, 0.75],
  [...HAZE, 1],
]

/** What the pixel at `point` mirrors of the window for an eye placed so that it sees `target`. */
function reflection(
  field: CpuTexture,
  point: Vector3,
  normal: Vector3,
  {
    target = new Vector3(1.3, 1.5, 0),
    rough = 0.06,
    f0 = 0.0784,
    shift = [0, 0, 0],
    gain = 1,
  } = {},
) {
  const reflected = target.clone().sub(point).normalize()
  const view = reflected.clone().negate().reflect(normal)
  const [r, g, b, a] = evaluatePortalSpecularLtc!(
    point.toArray().map((v, i) => v + shift[i]!),
    normal.toArray(),
    view.toArray(),
    reflected.toArray(),
    rough,
    f0,
    SKY,
    gain,
    { load: ([x]: number[]) => window[x!]!.map((v, i) => v + (x === 0 ? (shift[i] ?? 0) : 0)) },
    1,
    lut1,
    lut2,
    null,
    field,
    null,
  ) as number[]
  return { rgb: [r!, g!, b!], coverage: a! }
}

const tiles = new Vector3(1, 0, 0)

/** Moves the room against the voxels: how a wall falls between their centres changes its padding. */
const shifts = [
  [0, 0, 0],
  [0.1, 0.35, 0.2],
  [0.3, 0.17, 0.4],
]
const moved = (boxes: Box[], shift: number[]) =>
  boxes.map(({ centre, half }) => ({ centre: centre.map((v, i) => v + shift[i]!), half }))

test.each(shifts)('a glazed wall beside a window mirrors the live sky (%d, %d, %d)', (...shift) => {
  const field = cascade(moved(room, shift))
  for (const y of [0.3, 0.6, 1.5, 2.4, 2.7]) {
    for (const z of [0.7, 1.5, 3, 4.5]) {
      const point = new Vector3(0, y, z)
      const { rgb, coverage } = reflection(field, point, tiles, { shift })
      const cosine = new Vector3(1.3, 1.5, 0).sub(point).normalize().dot(tiles)
      const fresnel = 0.0784 + (1 - 0.0784) * (1 - cosine) ** 5
      expect(coverage).toBeGreaterThan(0.9)
      // The sky's own colour at the glaze's Fresnel reflectance, not the window's average.
      for (const c of [0, 1, 2]) {
        expect(rgb[c]! / (SKY[c]! * fresnel)).toBeGreaterThan(0.85)
        expect(rgb[c]! / (SKY[c]! * fresnel)).toBeLessThan(1.1)
      }
    }
  }
})

test.each(shifts)('walls and furniture still hide the window (%d, %d, %d)', (...shift) => {
  const field = cascade(moved(room, shift))
  // The side wall of the next room faces the window through the partition.
  for (const z of [0.8, 1.5, 3, 4.5])
    expect(
      reflection(field, new Vector3(7, 1.5, z), new Vector3(-1, 0, 0), { shift }).coverage,
    ).toBeLessThan(0.01)

  const point = new Vector3(0, 1.5, 3)
  const cabinet = { centre: [0.7, 1.5, 1.5], half: [0.4, 1.5, 0.3] }
  const blocked = cascade(moved([...room, cabinet], shift))
  expect(reflection(blocked, point, tiles, { shift }).coverage).toBeLessThan(0.05)
})

test.each(shifts)('a 0.1 m partition hides the window behind it (%d, %d, %d)', (...shift) => {
  const partition = { centre: [1, 1.5, 1.2], half: [1, 1.5, 0.05] }
  const field = cascade(moved([...room, partition], shift))
  for (const y of [0.3, 1.5, 2.7]) {
    const coverage = (z: number) =>
      reflection(field, new Vector3(0, y, z), tiles, { shift }).coverage
    for (const z of [2, 3, 4.5]) expect(coverage(z)).toBeLessThan(0.01)
    // Known limit: 0.5 m voxels cannot part a wall from a tile that is 0.35 m behind it.
    expect(coverage(1.6)).toBeLessThan(0.4)
  }
})

test('a pixel outside the volume never shows an unoccluded window', () => {
  const field = cascade(room)
  const shift = [GRID_FAR[0] * CELL_FAR, 0, 0]
  expect(reflection(field, new Vector3(0, 1.5, 1.5), tiles, { shift }).coverage).toBe(0)
})

test('the window gain scales the light of a window, never how much of it shows', () => {
  const field = cascade(room)
  const point = new Vector3(0, 1.5, 1.5)
  // The sky's image on a glaze, and the window's own haze on plaster.
  for (const finish of [{}, { rough: 0.56, f0: 0.04 }]) {
    const plain = reflection(field, point, tiles, finish)
    const bright = reflection(field, point, tiles, { ...finish, gain: 2.3 })
    expect(bright.coverage).toBe(plain.coverage)
    for (const c of [0, 1, 2]) expect(bright.rgb[c]! / plain.rgb[c]!).toBeCloseTo(2.3)
  }
})

test('a rough wall shows the window as a haze without a sky image', () => {
  const field = cascade(room)
  const point = new Vector3(0, 1.5, 1.5)
  const glazed = reflection(field, point, tiles).rgb
  const plaster = reflection(field, point, tiles, { rough: 0.56, f0: 0.04 }).rgb
  expect(plaster[0]).toBeLessThan(glazed[0]! / 2)
  expect(plaster[2]! / plaster[0]!).toBeCloseTo(1, 1)
})
