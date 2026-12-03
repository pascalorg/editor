// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, test } from 'bun:test'
import { daylightAdaptationAlpha } from './adaptation'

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
      ev += (2.2 - ev) * alpha
      whiteBalance += (2 - whiteBalance) * alpha
      lampView += (0 - lampView) * alpha
    }
    expect(Math.abs(ev - 2.2)).toBeLessThan(0.01)
    expect(3 * (whiteBalance - 2) ** 2).toBeLessThan(1e-5)
    expect(lampView).toBeLessThan(0.005)
  },
)

test('daylight keeps a visual ease on ordinary frames', () => {
  const alpha = daylightAdaptationAlpha(1 / 60)
  expect(alpha).toBeGreaterThan(0)
  expect(alpha).toBeLessThan(0.5)
})

test('idle and slow deltas never snap exposure or white balance', () => {
  expect(daylightAdaptationAlpha(30)).toBe(daylightAdaptationAlpha(0.1))
  expect(daylightAdaptationAlpha(30)).toBeLessThan(0.9)
  expect(daylightAdaptationAlpha(0)).toBe(0)
  expect(daylightAdaptationAlpha(-1)).toBe(0)
})
