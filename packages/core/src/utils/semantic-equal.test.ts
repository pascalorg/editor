import { expect, test } from 'bun:test'
import { areStoredValuesEqual } from './semantic-equal'

test('a field without a value equals a missing one, minus zero equals zero, and nothing else does', () => {
  const saved = { a: { path: [[0, 1]] } }
  expect(areStoredValuesEqual({ a: { path: [[0, 1]], host: undefined } }, saved)).toBe(true)
  expect(areStoredValuesEqual(saved, { a: { path: [[0, 1]], host: undefined } })).toBe(true)
  expect(areStoredValuesEqual([-0, 0], [0, -0])).toBe(true)
  for (const other of [
    { a: { path: [[0, 1]], host: null } },
    { a: { path: [[0, 2]] } },
    { a: { path: [[0, 1], undefined] } },
    { a: { path: { 0: [0, 1] } } },
    { a: { path: [[0, 1]] }, b: {} },
    {},
  ]) {
    expect(areStoredValuesEqual(other, saved)).toBe(false)
    expect(areStoredValuesEqual(saved, other)).toBe(false)
  }
})
