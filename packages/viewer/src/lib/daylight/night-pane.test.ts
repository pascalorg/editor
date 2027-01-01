import { afterEach, expect, test } from 'bun:test'
import { Color } from 'three'
import { luminance } from './lamp-flux'
import { addNightPane } from './night-pane'
import { daylightUniforms } from './runtime'
import { windowSky } from './sky'

const { ultraNightGlow } = daylightUniforms
afterEach(() => {
  ultraNightGlow.value = 0
  windowSky.glaze.value = 1
})

function pane(area: number, irradiance = 1.5) {
  const out = new Color(0.004, 0.005, 0.01)
  addNightPane(out, area, irradiance)
  return out
}

test('by day and below Ultra a window shows the sky alone', () => {
  expect(pane(2.5).toArray()).toEqual([0.004, 0.005, 0.01])
})

test('at dusk the sky still fills the panes; the lamplight on them takes over after it', () => {
  ultraNightGlow.value = 0.92
  windowSky.glaze.value = 6
  expect(pane(2.5).toArray()).toEqual([0.004, 0.005, 0.01])
  let last = 0
  for (const glaze of [3, 2.5, 2, 1.5, 1]) {
    windowSky.glaze.value = glaze
    const level = luminance(pane(2.5))
    expect(level).toBeGreaterThanOrEqual(last)
    last = level
  }
  expect(last).toBeGreaterThan(0.1)
})

test('it follows the lamps of the room, and a curtain wall keeps only a trace', () => {
  ultraNightGlow.value = 1
  const sky = luminance(new Color(0.004, 0.005, 0.01))
  const level = (area: number, irradiance?: number) => luminance(pane(area, irradiance)) - sky
  expect(level(2.5, 0)).toBeCloseTo(0, 10)
  expect(level(2.5, 3)).toBeCloseTo(2 * level(2.5, 1.5), 10)
  expect(level(6)).toBeLessThan(level(2.5))
  expect(level(30)).toBeCloseTo(0.1 * level(2.5), 10)
  // Neither violet nor navy: blue never leads.
  const { r, g, b } = pane(2.5)
  expect(g).toBeGreaterThan(b)
  expect(r).toBeGreaterThan(b)
})
