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

  // A workflow run's sandbox has no Node globals.
  test('works without Buffer', () => {
    const buffer = globalThis.Buffer
    // @ts-expect-error simulating a sandbox with no Node globals
    globalThis.Buffer = undefined
    try {
      expect(randomId(64)).toMatch(/^[0-9a-z]{64}$/)
    } finally {
      globalThis.Buffer = buffer
    }
  })

  test('draws every character, none favoured', () => {
    const counts = new Map<string, number>()
    for (const char of randomId(36_000)) counts.set(char, (counts.get(char) ?? 0) + 1)
    expect(counts.size).toBe(36)
    // 1000 expected each; a bias of the modulo kind would push some past 1200.
    for (const count of counts.values()) expect(count).toBeLessThan(1200)
  })
})
