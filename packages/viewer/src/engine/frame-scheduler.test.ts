import { afterEach, expect, test } from 'bun:test'
import { FrameScheduler } from './frame-scheduler'

test('input pulses are consumed once in both modes and never synthesized from unrelated wakes', () => {
  for (const mode of ['continuous', 'on-demand'] as const) {
    const inputTarget = new EventTarget()
    const scheduler = new FrameScheduler({
      mode,
      inputTarget,
      maxFps: 60,
      paused: false,
      externalLoop: false,
      disableDraw: false,
      bridgeGlobalDemand: false,
      publishGlobalDiagnostics: false,
      now: () => 0,
      onTick() {},
    })
    try {
      scheduler.start()
      scheduler.requestFrame('asset')
      expect(scheduler.consumeInteraction()).toBe(false)
      inputTarget.dispatchEvent(new Event('wheel'))
      expect(scheduler.consumeInteraction()).toBe(true)
      expect(scheduler.consumeInteraction()).toBe(false)
    } finally {
      scheduler.dispose()
    }
    inputTarget.dispatchEvent(new Event('pointerdown'))
    expect(scheduler.consumeInteraction()).toBe(false)
  }
})

const { requestAnimationFrame: realRaf, cancelAnimationFrame: realCancel } = globalThis
afterEach(() => {
  globalThis.requestAnimationFrame = realRaf
  globalThis.cancelAnimationFrame = realCancel
})

/** Runs an on-demand loop whose frame `n` holds the browser for `cost(n)` ms, until it rests. */
function framesUntilRest(cost: (frame: number) => number, requestAt?: number): number[] {
  let now = 0
  let next: FrameRequestCallback | null = null
  globalThis.requestAnimationFrame = (callback) => {
    next = callback
    return 1
  }
  globalThis.cancelAnimationFrame = () => {
    next = null
  }
  const drawn: number[] = []
  const scheduler = new FrameScheduler({
    mode: 'on-demand',
    inputTarget: null,
    maxFps: 60,
    paused: false,
    externalLoop: false,
    disableDraw: false,
    bridgeGlobalDemand: false,
    publishGlobalDiagnostics: false,
    settleMs: 1500,
    now: () => now,
    onTick() {
      const frame = drawn.push(now) - 1
      // What the request is for lands while the browser is held up.
      if (frame === requestAt) scheduler.requestFrame('material-texture')
      now += cost(frame)
    },
  })
  try {
    scheduler.start()
    while (next && drawn.length < 1000) {
      const tick: FrameRequestCallback = next
      next = null
      now += 1000 / 60
      tick(now)
    }
  } finally {
    scheduler.dispose()
  }
  return drawn
}

test('a frame that holds the browser for longer than the settle period does not end it', () => {
  const slow = 5
  const drawn = framesUntilRest((frame) => (frame === slow ? 2500 : 0), slow)
  // Nearly the whole period is left to draw what landed, at the usual rate.
  expect(drawn.length - slow).toBeGreaterThan(75)
  expect(drawn.at(-1)!).toBeLessThan(2500 + 2 * 1500)
})

test('a viewport where every frame is slow still comes to rest', () => {
  const drawn = framesUntilRest(() => 1000)
  expect(drawn.length).toBeGreaterThan(8)
  expect(drawn.length).toBeLessThanOrEqual(17)
})

test('at the usual rate the settle period is what it says', () => {
  const drawn = framesUntilRest(() => 0)
  expect(drawn.at(-1)!).toBeGreaterThan(1450)
  expect(drawn.at(-1)!).toBeLessThanOrEqual(1520)
})
