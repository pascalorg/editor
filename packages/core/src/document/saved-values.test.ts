import { expect, test } from 'bun:test'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { own, ownFields } from './values'

const equal = (left: unknown, right: unknown) =>
  areSemanticValuesEqual(left, right, (a, b) => a === b)

test('the document holds a value that equals what saving it gives back', () => {
  const written = {
    host: undefined,
    rotation: [-0, 1, -0],
    metadata: { source: undefined, turn: -0, rows: [{ note: undefined, at: 2 }] },
  }
  const saved = JSON.parse(JSON.stringify(written))
  expect(equal(own(written), saved)).toBe(true)
  // Values that cannot be cloned take another way in.
  const { call: _, ...rest } = own({ ...written, call: () => {} })
  expect(equal(rest, saved)).toBe(true)
  expect(written.metadata).toHaveProperty('source')
})

test('a write keeps the empty field that removes one, on both ways in', () => {
  for (const extra of [{}, { metadata: { note: undefined } }]) {
    const fields = ownFields({ ...extra, host: undefined, at: [0, 1], turn: 0 } as never)
    expect(Object.hasOwn(fields, 'host')).toBe(true)
    expect(fields).toStrictEqual({
      ...('metadata' in extra ? { metadata: {} } : {}),
      host: undefined,
      at: [0, 1],
      turn: 0,
    })
  }
})
