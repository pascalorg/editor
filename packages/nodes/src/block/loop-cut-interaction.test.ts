import { describe, expect, test } from 'bun:test'
import { resolveLoopCutSlideFactor } from './loop-cut-interaction'

describe('loop cut interaction', () => {
  test('defers multi-cut sliding while retaining single-cut slide input', () => {
    expect(resolveLoopCutSlideFactor(1, 0.8)).toBe(0.8)
    expect(resolveLoopCutSlideFactor(3, 0.8)).toBe(0.5)
  })
})
