import { describe, expect, test } from 'bun:test'
import {
  computeScaleForDimension,
  editableDimensionAxes,
  MAX_ITEM_SCALE,
  MIN_ITEM_SCALE,
  sameScale,
} from './dimensions'

describe('item physical dimension scale math (#1307)', () => {
  test('unlocked edit updates only the edited axis to requested / asset.dimensions[axis]', () => {
    const next = computeScaleForDimension([1.8, 0.75, 0.9], [1, 1, 1], 0, 0.9, false)
    expect(next).toEqual([0.5, 1, 1])

    const nextHeight = computeScaleForDimension([1.8, 0.75, 0.9], [0.5, 1, 1], 1, 1.5, false)
    expect(nextHeight).toEqual([0.5, 2, 1])

    const nextDepth = computeScaleForDimension([1.8, 0.75, 0.9], [0.5, 2, 1], 2, 0.45, false)
    expect(nextDepth).toEqual([0.5, 2, 0.5])
  })

  test('uniform lock applies the same factor to all three axes and preserves aspect ratio', () => {
    const fromUniform = computeScaleForDimension([1.8, 0.75, 0.9], [1, 1, 1], 0, 0.9, true)
    expect(fromUniform).toEqual([0.5, 0.5, 0.5])

    // Already non-uniform item (3.6 x 0.75 x 0.9): halving width to 1.8 halves all three axes.
    const fromNonUniform = computeScaleForDimension([1.8, 0.75, 0.9], [2, 1, 1], 0, 1.8, true)
    expect(fromNonUniform).toEqual([1, 0.5, 0.5])
  })

  test('preserves negative mirrored signs and enforces MIN_ITEM_SCALE floor', () => {
    const mirrored = computeScaleForDimension([2, 1, 1], [-1, 1, 1], 0, 1, true)
    expect(mirrored).toEqual([-0.5, 0.5, 0.5])

    const clamped = computeScaleForDimension([2, 1, 1], [1, 1, 1], 0, 0.001, false)
    expect(clamped).toEqual([MIN_ITEM_SCALE, 1, 1])
  })

  test('stays within the Scale control bounds and rejects a non-finite quotient', () => {
    expect(computeScaleForDimension([1, 1, 1], [1, 1, 1], 0, 50, false)).toEqual([
      MAX_ITEM_SCALE,
      1,
      1,
    ])
    // Locked: the widest axis reaches the maximum first and stops the shared factor there.
    expect(computeScaleForDimension([1, 1, 1], [1, 2, 1], 0, 50, true)).toEqual([5, 10, 5])
    expect(computeScaleForDimension([Number.MIN_VALUE, 1, 1], [1, 1, 1], 0, 1, false)).toBeNull()
  })

  test('the aspect lock keeps proportions when an axis is at the minimum', () => {
    expect(computeScaleForDimension([1, 1, 1], [1, MIN_ITEM_SCALE, 1], 0, 0.5, true)).toEqual([
      1,
      MIN_ITEM_SCALE,
      1,
    ])
    expect(computeScaleForDimension([1, 1, 1], [1, 0.02, 1], 0, 0.25, true)).toEqual([
      0.5,
      MIN_ITEM_SCALE,
      0.5,
    ])
  })

  test('sameScale treats a round-trip through division as equal', () => {
    expect(sameScale([0.14 / 1.4, 1, 1], [0.1, 1, 1])).toBe(true)
    expect(sameScale([0.1001, 1, 1], [0.1, 1, 1])).toBe(false)
  })

  test('guards against missing, zero, negative, or non-finite asset dimensions', () => {
    expect(editableDimensionAxes(undefined)).toEqual([])
    expect(editableDimensionAxes([0, 0, 0])).toEqual([])
    expect(editableDimensionAxes([1.2, 0, 0.8])).toEqual([0, 2])
    expect(editableDimensionAxes([Number.NaN, -1, Number.POSITIVE_INFINITY])).toEqual([])

    expect(computeScaleForDimension(undefined, [1, 1, 1], 0, 0.9, true)).toBeNull()
    expect(computeScaleForDimension([0, 1, 1], [1, 1, 1], 0, 0.9, true)).toBeNull()
    expect(computeScaleForDimension([0, 1, 1], [1, 1, 1], 0, 0.9, false)).toBeNull()
    expect(computeScaleForDimension([1, 1, 1], [1, 1, 1], 0, 0, true)).toBeNull()
    expect(computeScaleForDimension([1, 1, 1], [1, 1, 1], 0, -0.5, false)).toBeNull()
    expect(computeScaleForDimension([1, 1, 1], [1, 1, 1], 0, Number.NaN, true)).toBeNull()
  })
})
