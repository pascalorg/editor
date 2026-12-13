// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, spyOn, test } from 'bun:test'
import { createBatchSettleWindow, notifyUserEditCommitted } from './committed-edit'

test('only an isolated user commit shortens a pending wave, once, and repeat commits coalesce', () => {
  let now = 10_000
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const walls = createBatchSettleWindow(180)
  const nodes = createBatchSettleWindow(180)
  try {
    expect(walls.delay(false)).toBe(180)
    notifyUserEditCommitted()
    expect(walls.delay(true)).toBe(180)
    expect(walls.delay(false)).toBe(32)
    walls.drained()
    expect(walls.delay(false)).toBe(180)
    expect(nodes.delay(false)).toBe(32)
    now += 60
    notifyUserEditCommitted()
    expect(nodes.delay(false)).toBe(180)
    expect(walls.delay(false)).toBe(180)
    now += 200
    notifyUserEditCommitted()
    expect(nodes.delay(false)).toBe(32)
    now += 1001
    expect(nodes.delay(false)).toBe(180)
  } finally {
    clock.mockRestore()
  }
})
