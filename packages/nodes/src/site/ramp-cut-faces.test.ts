import { expect, test } from 'bun:test'
import { createTerrainField } from '@pascal-app/core'
import { type GroundCutFaceSpec, rampCutFaces } from './ramp-cut-faces'
import type { TerrainHoleBoundary } from './terrain-holes'

// Level ground at the datum, and a roadway on the square x 0..1, z 0..1: the ground lies on the
// left of the square's edges as the rim runs them.
const field = createTerrainField({ cols: 5, rows: 5, spacing: 1, origin: [-2, -2] })
const ring: [number, number][] = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
]
const boundary = {
  points: ring,
  rim: ring.map((_, a) => ({ a: (a + 1) % 4, b: a })),
} as unknown as TerrainHoleBoundary

/** Whether every face looks from the roadway's middle to the ground, by its normals and winding. */
function looksOutward(structure: { top: number; bottom: number }): boolean[] {
  const cut: GroundCutFaceSpec = { ring, structureAt: () => structure }
  const { positions, normals, indices } = rampCutFaces(boundary, [cut], field)!
  const at = (array: Float32Array, i: number) => [...array.slice(i * 3, i * 3 + 3)]
  const seen: boolean[] = []
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => at(positions, indices[i + k]!)) as number[][]
    const normal = at(normals, indices[i]!)
    const u = b!.map((value, k) => value - a![k]!)
    const v = c!.map((value, k) => value - a![k]!)
    const wound = [u[1]! * v[2]! - u[2]! * v[1]!, 0, u[0]! * v[1]! - u[1]! * v[0]!]
    expect(wound[0]! * normal[0]! + wound[2]! * normal[2]!).toBeGreaterThan(0)
    const middle = [(a![0]! + b![0]! + c![0]!) / 3 - 0.5, (a![2]! + b![2]! + c![2]!) / 3 - 0.5]
    seen.push(middle[0]! * normal[0]! + middle[1]! * normal[2]! > 0)
  }
  return seen
}

test('the bank of a cut is seen from the roadway, the side of a fill from the ground beside it', () => {
  expect(new Set(looksOutward({ top: -1, bottom: -1.2 }))).toEqual(new Set([false]))
  expect(new Set(looksOutward({ top: 1.2, bottom: 1 }))).toEqual(new Set([true]))
})
