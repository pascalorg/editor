import { expect, test } from 'bun:test'
import { applyDaylightBalance, daylightBalance } from './daylight-balance'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'
import { windowSky } from './sky'
import { windowGlare } from './window-radiance'

const read = () => ({
  sky: daylightUniforms.ultraSkyScale.value,
  nightGlow: daylightUniforms.ultraNightGlow.value,
  windowGlow: daylightUniforms.windowGlow.value,
  emissiveBoost: daylightUniforms.emissiveBoost.value,
  emitterDisplay: daylightUniforms.emitterDisplay.value,
  windowGain: daylightUniforms.ultraWindowGain.value,
  windowGlare: windowGlare.value,
  closeLight: daylightUniforms.ultraCloseLight.value,
  dimRoom: daylightUniforms.ultraDimRoom.value,
  hallBounce: daylightUniforms.ultraHallBounce.value,
  skySpread: daylightUniforms.ultraSkySpread.value,
  indoorEnv: daylightRooms.indoorEnv.value,
  bounceGain: daylightRooms.bounceGain.value,
  portalGain: daylightRooms.portalGain.value,
  lampGain: daylightRooms.lampGain.value,
  windowSkyLight: windowSky.light.value.toArray(),
  windowSkyPane: windowSky.pane.value.toArray(),
  windowSkyFill: windowSky.fill.value,
  windowSkyGlaze: windowSky.glaze.value,
})
const plainWindowSky = {
  windowSkyLight: [1, 1, 1],
  windowSkyPane: [1, 1, 1],
  windowSkyFill: 1,
  windowSkyGlaze: 1,
}
const defaults = read()

test('every tier below Ultra keeps the uniforms defaults at any hour', () => {
  expect(defaults).toMatchObject({
    bounceGain: 1.5,
    portalGain: 2.5,
    indoorEnv: 0.1,
    lampGain: 1,
    emitterDisplay: 4,
    windowGain: 1,
    windowGlare: 0,
    closeLight: 0,
    dimRoom: 0,
    hallBounce: 0,
    skySpread: 0,
    ...plainWindowSky,
  })
  for (let elevation = -90; elevation <= 90; elevation += 3) {
    const balance = daylightBalance(elevation, false)
    expect(balance.sunBoost).toBe(1)
    applyDaylightBalance(balance)
    expect(read()).toEqual(defaults)
  }
})

test('Ultra relights the day through the windows, and leaving it restores the defaults', () => {
  try {
    applyDaylightBalance(daylightBalance(45, true))
    const day = read()
    expect(day.portalGain).toBeCloseTo(2.95)
    expect(day.bounceGain).toBeCloseTo(1.35)
    expect(day.windowGain).toBeCloseTo(2.3)
    expect(day.indoorEnv).toBeCloseTo(0.055)
    expect(day).toMatchObject({ nightGlow: 0, emitterDisplay: 4, closeLight: 1, windowGlare: 1 })
    expect(day).toMatchObject({ dimRoom: 1, hallBounce: 0, skySpread: 1, ...plainWindowSky })

    applyDaylightBalance(daylightBalance(-20, true))
    const night = read()
    // The day's window balance has faded out; the lamps carry the scene.
    expect(night).toMatchObject({
      portalGain: 2.5,
      bounceGain: 1.5,
      indoorEnv: 0.025,
      nightGlow: 1,
      emitterDisplay: 20,
      windowGain: 1,
      windowGlare: 0,
      closeLight: 1,
      dimRoom: 0,
      hallBounce: 1,
      skySpread: 0,
    })
    expect(night.lampGain).toBeGreaterThan(1)
  } finally {
    applyDaylightBalance(daylightBalance(0, false))
  }
  expect(read()).toEqual(defaults)
})

test('windows dazzle by day alone: never beside the glow of the night, and without a step', () => {
  let last = 0
  for (let elevation = -20; elevation <= 90; elevation += 0.25) {
    const { windowGlare: glare, nightGlow } = daylightBalance(elevation, true)
    if (elevation <= 1) expect(glare).toBe(0)
    if (glare > 0) expect(nightGlow).toBe(0)
    expect(glare).toBeGreaterThanOrEqual(last)
    expect(glare - last).toBeLessThan(0.05)
    last = glare
  }
  expect(last).toBe(1)
})

test('Ultra opens the rooms to the blue hour alone, and darkens the windows of deep night', () => {
  const at = (elevation: number) => {
    const { windowGain, skyLight, pane, skyFill, glazeGain } = daylightBalance(elevation, true)
    return { windowGain, skyLight, pane, skyFill, glazeGain }
  }
  const white: [number, number, number] = [1, 1, 1]
  const plain = { skyLight: white, pane: white, skyFill: 1, glazeGain: 1 }
  for (const elevation of [-14, -12, -10, -9])
    expect(at(elevation)).toEqual({ ...plain, windowGain: 1 })
  for (const elevation of [6, 30, 90]) expect(at(elevation)).toEqual({ ...plain, windowGain: 2.3 })
  expect(at(-20)).toMatchObject({ ...plain, pane: [1.8, 1.25, 0.42] })

  const dusk = at(-4)
  expect(dusk).toMatchObject({ pane: [1, 1, 1], skyFill: 2, glazeGain: 6 })
  expect(dusk.windowGain).toBeCloseTo(1.6)
  // No hour stands out from the next: a live clock moves a quarter of a degree a minute.
  for (let elevation = -20; elevation < 10; elevation += 0.25) {
    const [now, next] = [at(elevation), at(elevation + 0.25)]
    expect(Math.abs(next.skyFill - now.skyFill)).toBeLessThan(0.25)
    expect(Math.abs(next.glazeGain - now.glazeGain)).toBeLessThan(0.5)
    expect(Math.abs(next.windowGain - now.windowGain)).toBeLessThan(0.1)
    for (const i of [0, 1, 2]) {
      expect(Math.abs(next.skyLight[i]! - now.skyLight[i]!)).toBeLessThan(0.06)
      expect(Math.abs(next.pane[i]! - now.pane[i]!)).toBeLessThan(0.1)
    }
  }
})
