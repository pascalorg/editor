import { expect, test } from 'bun:test'
import { indoorEV, meterEV, skyIrradiance } from './photometry'
import { createDaylightSky, WEATHER_COVER, type Weather } from './sky'
import { presetInstant, solarLight, type TimeOfDay } from './solar'

// Linear readback from a horizontal 18% grey, specular-free card under a 256px
// sky PMREM (gain 0.88, no key). Keep the approximate CPU integral within 15% of each sample.
const cases: [string, number, number, TimeOfDay, Weather, number, number, number][] = [
  ['Paris winter', 48.86, 2.35, 'midday', 'fair', 0.06657, 1.42, 1.51],
  ['Dubai winter', 25.2, 55.27, 'midday', 'fair', 0.06566, 1.05, 1.12],
  ['golden', 48.86, 2.35, 'golden', 'fair', 0.05492, 1.83, 2.01],
  ['overcast', 48.86, 2.35, 'midday', 'overcast', 0.07884, 1.4, 1.57],
  ['dusk', 48.86, 2.35, 'blue', 'fair', 0.01682, 4.2, 4.55],
  ['night', 48.86, 2.35, 'night', 'fair', 0.001788, 4.5, 4.6],
]
for (const [title, lat, lng, preset, weather, grey, low, high] of cases) {
  test(`meter follows PMREM grey reference at ${title}`, () => {
    const date = presetInstant(new Date(2026, 11, 12, 12), lat, lng, preset)
    const sun = solarLight(date, lat, lng, 0)
    const sky = createDaylightSky()
    const cover = WEATHER_COVER[weather]
    sky.update(sun, cover)
    const c = skyIrradiance(sky.radianceCpu)
    const skyE = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b
    expect(Math.abs((0.18 * skyE) / Math.PI / grey - 1)).toBeLessThan(0.15)
    const intensity =
      sun.elevation < 1 ? 0.18 * sun.night : 3.4 * sun.strength * (1 - 0.5 * cover ** 1.6)
    const exposure = 2 ** meterEV(skyE + intensity * Math.max(0.15, sun.direction.y))
    expect(exposure).toBeGreaterThan(low)
    expect(exposure).toBeLessThan(high)
  })
}

test('interior metering preserves bright-room headroom and caps the dark-room lift', () => {
  expect(indoorEV(3.2)).toBeCloseTo(-0.16, 5)
  expect(indoorEV(1.6)).toBeCloseTo(0.44, 5)
  expect(indoorEV(0.8)).toBeCloseTo(1.04, 5)
  expect(indoorEV(0.35)).toBe(1.68)
  expect(indoorEV(0)).toBe(1.68)
  expect(indoorEV(32)).toBe(-0.5)
})
