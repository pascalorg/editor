import { afterEach, describe, expect, test } from 'bun:test'
import { randomId } from './random-id'

describe('randomId', () => {
  const originalRandomUUID = crypto.randomUUID

  afterEach(() => {
    crypto.randomUUID = originalRandomUUID
  })

  test('is 16 lowercase alphanumerics by default and honours size', () => {
    expect(randomId()).toMatch(/^[0-9a-z]{16}$/)
    expect(randomId(32)).toMatch(/^[0-9a-z]{32}$/)
  })

  test('does not repeat', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => randomId()))
    expect(ids.size).toBe(1000)
  })

  // A plain-HTTP origin is not a secure context, so it has no crypto.randomUUID.
  test('works without crypto.randomUUID', () => {
    // @ts-expect-error simulating an insecure context
    crypto.randomUUID = undefined
    expect(randomId()).toMatch(/^[0-9a-z]{16}$/)
  })
})
