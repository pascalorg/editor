import { describe, expect, test } from 'bun:test'
import { type Color, Vector3 } from 'three'
import { WEATHERS } from '../../store/use-viewer'
import { meterEV, skyIrradiance } from './photometry'
import { createDaylightSky, WEATHER_COVER, WEATHER_LIGHT, type Weather } from './sky'
import { presetInstant, solarLight, type TimeOfDay } from './solar'

const luminance = (c: Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b

function under(weather: Weather, preset: TimeOfDay) {
  const sun = solarLight(
    presetInstant(new Date(2026, 5, 21, 12), 48.86, 2.35, preset),
    48.86,
    2.35,
    0,
  )
  const sky = createDaylightSky()
  const cover = WEATHER_COVER[weather]
  const { sky: through, sun: beam } = WEATHER_LIGHT[weather]
  sky.update(sun, cover, through)
  const skyE = luminance(skyIrradiance(sky.radianceCpu))
  // The key light of `DaylightAtmosphere`, which is the moon below 1°.
  const key =
    sun.elevation < 1
      ? 0.18 * sun.night
      : 3.4 * sun.strength * (1 - 0.5 * cover ** 1.6) * beam * Math.max(0.15, sun.direction.y)
  return { sky, sun, skyE, key, shown: skyE * 2 ** meterEV(skyE + key) }
}

describe('the light of a rainy sky', () => {
  test('has every weather, in order of its clouds', () => {
    expect([...WEATHERS]).toEqual(Object.keys(WEATHER_COVER) as Weather[])
    const covers = WEATHERS.map((weather) => WEATHER_COVER[weather])
    expect(covers).toEqual(covers.toSorted((a, b) => a - b))
    expect(covers.at(-1)).toBe(1)
  })

  test('is what it was under the four dry skies', () => {
    for (const weather of ['clear', 'fair', 'cloudy', 'overcast'] as const)
      expect(WEATHER_LIGHT[weather]).toEqual({ sky: 1, sun: 1 })
  })

  test.each(['dawn', 'midday', 'golden'] as const)(
    'darkens from overcast to rain to storm at %s, after the eye has adapted too',
    (preset) => {
      const [overcast, rain, storm] = (['overcast', 'rain', 'storm'] as const).map((weather) =>
        under(weather, preset),
      ) as [ReturnType<typeof under>, ReturnType<typeof under>, ReturnType<typeof under>]
      for (const field of ['skyE', 'key', 'shown'] as const) {
        expect(rain[field]).toBeLessThan(overcast[field])
        expect(storm[field]).toBeLessThan(rain[field])
      }
      expect(storm.shown).toBeLessThan(0.85 * overcast.shown)
      // Next to no shadow of its own.
      expect(storm.key).toBeLessThan(0.15 * under('clear', preset).key)
    },
  )

  test('keeps the night sky of an overcast one', () => {
    const [overcast, storm] = [under('overcast', 'night'), under('storm', 'night')]
    expect(storm.key).toBe(overcast.key)
    expect(storm.skyE / overcast.skyE).toBeGreaterThan(0.85)
  })

  test('is finite and never negative in every direction', () => {
    for (const weather of WEATHERS)
      for (const preset of ['dawn', 'midday', 'golden', 'blue', 'night'] as const) {
        const { sky } = under(weather, preset)
        for (const y of [-1, -0.3, 0, 0.02, 0.3, 1])
          for (const x of [-1, 0, 1])
            for (const channel of sky.radianceCpu(new Vector3(x, y, 0.2)).toArray()) {
              expect(Number.isFinite(channel)).toBe(true)
              expect(channel).toBeGreaterThanOrEqual(0)
            }
      }
  })
})
