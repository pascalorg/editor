import { expect, test } from 'bun:test'
import { createEngineFrameClock } from './frame-clock'

test('60 Hz timestamps rounded to tenths do not drop a frame or double the next step', () => {
  const clock = createEngineFrameClock()
  const interval = 1000 / 60
  const ticks = Array.from({ length: 601 }, (_, i) =>
    clock.sample(Math.round(i * interval * 10) / 10, interval),
  )
  expect(ticks.filter((t) => t !== null)).toHaveLength(600)
  expect(clock.currentTime).toBeCloseTo(10, 7)
})

test('a faster display still respects the chosen cap, rest and a late frame', () => {
  for (const fps of [20, 50, 60]) {
    const clock = createEngineFrameClock()
    const dt = 1000 / fps
    const ticks = Array.from({ length: 1201 }, (_, i) =>
      clock.sample(Math.round((i * 10000) / 120) / 10, dt),
    )
    expect(ticks.filter((t) => t !== null)).toHaveLength(fps * 10)
    expect(clock.currentTime).toBeCloseTo(10, 7)
    expect(clock.sample(10500, dt)).toBeCloseTo(10.5, 7)
    expect(clock.resume(60000, dt)).toBeCloseTo(10.5 + 1 / fps, 7)
    expect(clock.sample(60000 + dt - 1, dt)).toBeNull()
    expect(clock.sample(60000 + dt, dt)).toBeCloseTo(10.5 + 2 / fps, 7)
  }
})
