// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, test } from 'bun:test'
import {
  adaptAndSnapDaylightValue,
  adaptDaylightValue,
  DAYLIGHT_EV_SETTLE_EPS,
  daylightAdaptationAlpha,
} from './adaptation'

test.each([2, 10, 30, 60, 144])(
  'daylight exposure and white balance settle within about 350 ms of rendered time at %i fps',
  (fps) => {
    // Cover the entire EV and white-balance range, not only a typical small change.
    let ev = -0.5
    let whiteBalance = 0.5
    let lampView = 1
    const frames = Math.ceil(0.35 / Math.min(0.1, 1 / fps))
    for (let i = 0; i < frames; i++) {
      const alpha = daylightAdaptationAlpha(1 / fps)
      ev = adaptDaylightValue(ev, 2.2, alpha)
      whiteBalance += (2 - whiteBalance) * alpha
      lampView = adaptDaylightValue(lampView, 0, alpha)
    }
    expect(Math.abs(ev - 2.2)).toBeLessThan(0.01)
    expect(3 * (whiteBalance - 2) ** 2).toBeLessThan(1e-5)
    expect(lampView).toBeLessThan(0.005)
  },
)

test('ordinary frames ease, and idle or slow deltas never snap exposure or white balance', () => {
  expect(daylightAdaptationAlpha(1 / 60)).toBeGreaterThan(0)
  expect(daylightAdaptationAlpha(1 / 60)).toBeLessThan(0.5)
  expect(daylightAdaptationAlpha(30)).toBe(daylightAdaptationAlpha(0.1))
  expect(daylightAdaptationAlpha(30)).toBeLessThan(0.9)
  expect(daylightAdaptationAlpha(0)).toBe(0)
  expect(daylightAdaptationAlpha(-1)).toBe(0)
})

test('EV and lamp adaptation snap exactly from either side of the target', () => {
  for (const target of [2.2, 0.81]) {
    expect(adaptDaylightValue(target + 0.000099, target, 0.2)).toBe(target)
    expect(adaptDaylightValue(target - 0.000099, target, 0.2)).toBe(target)
    expect(adaptDaylightValue(target + 0.00011, target, 0.2)).toBeGreaterThan(target)
  }
})

test('0.1 EV step at 50 fps settles to exact target within 140 ms under DAYLIGHT_EV_SETTLE_EPS', () => {
  let ev = 0
  const target = 0.1
  const alpha = daylightAdaptationAlpha(1 / 50)
  let frames = 0
  while (ev !== target && frames < 30) {
    ev = adaptDaylightValue(ev, target, alpha, DAYLIGHT_EV_SETTLE_EPS)
    frames++
  }
  expect(ev).toBe(target)
  expect(frames * 20).toBeLessThanOrEqual(140)
})

test('adaptAndSnapDaylightValue snaps immediately when a lerp step enters <= snap', () => {
  // With error slightly above snap=0.01 and gain=0.5, the lerped value lands inside <= 0.01 and must snap directly to target.
  expect(adaptAndSnapDaylightValue(0.085, 0.1, 0.5, DAYLIGHT_EV_SETTLE_EPS)).toBe(0.1)
  expect(adaptAndSnapDaylightValue(0.115, 0.1, 0.5, DAYLIGHT_EV_SETTLE_EPS)).toBe(0.1)
})
