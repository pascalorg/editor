// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { describe, expect, test } from 'bun:test'
import { DEBUG_AOVS, debugAovIndex, parseDebugAov } from './debug-aov'

describe('debug-aov helpers', () => {
  test('parseDebugAov accepts known AOV modes and falls back to beauty', () => {
    for (const aov of DEBUG_AOVS) {
      expect(parseDebugAov(aov)).toBe(aov)
    }
    expect(parseDebugAov(null)).toBe('beauty')
    expect(parseDebugAov(undefined)).toBe('beauty')
    expect(parseDebugAov('')).toBe('beauty')
    expect(parseDebugAov('invalid-pass')).toBe('beauty')
  })

  test('debugAovIndex maps beauty to 0 and diagnostics to distinct 1..N indices', () => {
    expect(debugAovIndex('beauty')).toBe(0)
    const seen = new Set(DEBUG_AOVS.map((aov) => debugAovIndex(aov)))
    expect(seen.size).toBe(DEBUG_AOVS.length)
    for (let i = 0; i < DEBUG_AOVS.length; i++) {
      expect(debugAovIndex(DEBUG_AOVS[i]!)).toBe(i)
    }
  })
})
