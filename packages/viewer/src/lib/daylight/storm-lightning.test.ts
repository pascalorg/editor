import { afterEach, describe, expect, test } from 'bun:test'
import { PerspectiveCamera, Vector3 } from 'three'
import {
  cameraHeading,
  LightningStorm,
  triggerStormLightning,
} from '../../components/viewer/storm-lightning'
import { cloudField } from './cloud-field'
import {
  createRibbonBuffers,
  LightningSchedule,
  MAX_RIBBON_POINTS,
  planStrike,
  STRIKE_KINDS,
  type Strike,
  type StrikePlace,
  strikeLevel,
  strikeLight,
  strikePeak,
  strikeTip,
  writeRibbons,
} from './storm-lightning'
import { cloudFlash } from './volumetric-clouds'

const HOUSE: StrikePlace = { eye: { x: 12, y: 1.7, z: -5 }, base: 640, top: 920, heading: 0.4 }
const SEEDS = Array.from({ length: 60 }, (_, i) => i * 7919 + 1)
const plans = (kind: Strike['kind'], place = HOUSE) =>
  SEEDS.map((seed) => planStrike(kind, place, seed))
const pointsOf = ({ points }: { points: Float32Array }) =>
  Array.from({ length: points.length / 3 }, (_, i) => new Vector3().fromArray(points, i * 3))

afterEach(() => {
  cloudFlash.lightningIntensity.value = 0
})

describe('a strike', () => {
  test('is the same for the same seed, and another for another', () => {
    for (const kind of STRIKE_KINDS) {
      expect(planStrike(kind, HOUSE, 7)).toEqual(planStrike(kind, HOUSE, 7))
      expect(planStrike(kind, HOUSE, 7)).not.toEqual(planStrike(kind, HOUSE, 8))
    }
  })

  test('flashes more than once within a second or so, up at once and down slower', () => {
    for (const kind of STRIKE_KINDS)
      for (const strike of plans(kind)) {
        const step = 0.002
        const levels = Array.from(
          { length: Math.ceil(strike.duration / step) },
          (_, i) => strikeLevel(strike, i * step).level,
        )
        const flashes = levels.filter(
          (level, i) =>
            level > 0.3 && level > (levels[i - 1] ?? 0) && level >= (levels[i + 1] ?? 0),
        )
        expect(flashes.length).toBeGreaterThanOrEqual(2)
        expect(Math.max(...levels)).toBeLessThanOrEqual(1)
        expect(strikeLevel(strike, strikePeak(strike)).level).toBeCloseTo(1, 6)
        expect(strikeTip(strike, strikePeak(strike))).toBe(1)
        expect(strike.duration).toBeGreaterThan(0.3)
        expect(strike.duration).toBeLessThan(2)
        expect(strikeLevel(strike, -0.01).level).toBe(0)
        expect(strikeLevel(strike, strike.duration).level).toBe(0)
        expect(levels.at(-1)).toBeLessThan(0.02)
      }
  })

  test('swells once and faintly for who asked for less motion', () => {
    for (const kind of STRIKE_KINDS) {
      const calm = planStrike(kind, HOUSE, 3, { calm: true })
      expect(calm.strokes).toHaveLength(1)
      expect(calm.strokes[0]!.peak).toBeLessThan(0.7)
    }
  })

  test('is 320 to 1800 m away, and its thunder as late as sound takes', () => {
    for (const kind of STRIKE_KINDS)
      for (const strike of plans(kind)) {
        expect(strike.distanceM).toBeGreaterThan(319)
        expect(strike.distanceM).toBeLessThanOrEqual(1800)
        expect(strike.delaySec).toBeCloseTo(strike.distanceM / 343, 6)
        const lit = strike.channels[0] ? pointsOf(strike.channels[0]) : strike.lights
        const nearest = Math.min(...lit.map((at) => at.distanceTo(HOUSE.eye as Vector3)))
        expect(strike.distanceM).toBeCloseTo(nearest, 2)
      }
    const aimed = planStrike('ground', HOUSE, 5, { azimuthRad: Math.PI / 2, reachM: 1000 })
    const foot = pointsOf(aimed.channels[0]!).at(-1)!
    expect(foot.x - HOUSE.eye.x).toBeCloseTo(1000, 3)
    expect(foot.z - HOUSE.eye.z).toBeCloseTo(0, 3)
  })
})

describe('its channels', () => {
  test('run from the clouds to the horizon, with two to five forks that never land', () => {
    for (const height of [1.7, 30, 200])
      for (const strike of plans('ground', { ...HOUSE, eye: { ...HOUSE.eye, y: height } })) {
        const [trunk, ...forks] = strike.channels.map(pointsOf)
        expect(trunk!.length).toBeGreaterThan(100)
        expect(trunk![0]!.y).toBeGreaterThan(HOUSE.base)
        expect(trunk!.at(-1)!.y).toBeCloseTo(height, 3)
        const main = strike.channels.slice(1).filter(({ points }) => points.length / 3 === 33)
        expect(main.length).toBeGreaterThanOrEqual(2)
        expect(main.length).toBeLessThanOrEqual(5)
        for (const fork of forks)
          for (const at of fork) {
            expect(at.y).toBeGreaterThanOrEqual(HOUSE.base * 0.1 - 1e-3)
            expect(at.y).toBeLessThanOrEqual(HOUSE.base + 1e-3)
          }
        // Jagged: longer than the straight line, but still a stroke that falls.
        const run = trunk!.slice(1).reduce((sum, at, i) => sum + at.distanceTo(trunk![i]!), 0)
        const straight = trunk![0]!.distanceTo(trunk!.at(-1)!)
        expect(run / straight).toBeGreaterThan(1.03)
        expect(run / straight).toBeLessThan(2)
      }
  })

  test('crawl under the clouds, wide and flat, and take their light along', () => {
    for (const strike of plans('crawler')) {
      const points = strike.channels.flatMap(pointsOf)
      for (const { y } of points) {
        expect(y).toBeGreaterThanOrEqual(HOUSE.base - 70)
        expect(y).toBeLessThanOrEqual(HOUSE.base)
      }
      const trunk = pointsOf(strike.channels[0]!)
      expect(trunk[0]!.distanceTo(trunk.at(-1)!)).toBeGreaterThan(600)
      expect(strike.channels.length).toBeGreaterThanOrEqual(7)
      const [early, late] = [0, strike.growth].map((at) => strikeLight(strike, at, new Vector3()))
      expect(early!.distanceTo(late!)).toBeGreaterThan(250)
      for (const { y } of [early!, late!]) {
        expect(y).toBeGreaterThan(HOUSE.base)
        expect(y).toBeLessThan(HOUSE.top)
      }
    }
  })

  test('fit the buffers, which are finite and used again', () => {
    const buffers = createRibbonBuffers()
    for (const kind of ['ground', 'crawler'] as const)
      for (const { channels } of plans(kind)) {
        const whole = channels.reduce((sum, { points }) => {
          const last = points.length / 3 - 1
          return sum + last + 1 + last / 4 + 1
        }, 0)
        const { vertices, indices } = writeRibbons(channels, buffers)
        expect(vertices).toBe(whole * 2)
        expect(vertices).toBeLessThanOrEqual(MAX_RIBBON_POINTS * 2)
        expect(Math.max(...buffers.index.subarray(0, indices))).toBe(vertices - 1)
        for (const part of [buffers.position, buffers.along, buffers.shape])
          expect(part.every(Number.isFinite)).toBe(true)
      }
  })
})

test('strikes come every 4 to 11 seconds, some on each other’s heels, of every kind', () => {
  const schedule = new LightningSchedule(11)
  const times: number[] = []
  const kinds = new Map<string, number>()
  for (let i = 0; i < 36_000; i++) {
    const due = schedule.step(0.1)
    if (!due) continue
    times.push(i / 10)
    kinds.set(due.kind, (kinds.get(due.kind) ?? 0) + 1)
  }
  const gaps = times.slice(1).map((at, i) => at - times[i]!)
  expect(times[0]).toBeLessThanOrEqual(4)
  const close = gaps.filter((gap) => gap <= 1.7)
  const apart = gaps.filter((gap) => gap > 1.7)
  expect(close.length / gaps.length).toBeGreaterThan(0.15)
  expect(close.length / gaps.length).toBeLessThan(0.5)
  expect(Math.min(...apart)).toBeGreaterThanOrEqual(3.9)
  expect(Math.max(...apart)).toBeLessThanOrEqual(11.2)
  for (const kind of STRIKE_KINDS) expect(kinds.get(kind)! / times.length).toBeGreaterThan(0.15)
})

describe('a storm on stage', () => {
  const camera = new PerspectiveCamera()
  camera.position.set(0, 2, 0)
  camera.updateMatrixWorld()

  test('is dark until it strikes, lights bolt and clouds together, and is dark again', () => {
    cloudField.base.value = 640
    cloudField.top.value = 920
    const storm = new LightningStorm(1)
    const { mesh, level } = storm.bolt
    expect(storm.step(0.016, camera)).toBe(0)
    expect(cloudFlash.lightningIntensity.value).toBe(0)

    const strike = storm.start('ground', camera, { seed: 7 })
    let brightest = 0
    let elapsed = 0
    for (; storm.strike === strike && elapsed < 3; elapsed += 1 / 60) {
      brightest = Math.max(brightest, storm.step(1 / 60, camera))
      expect(cloudFlash.lightningIntensity.value > 0).toBe(level.value > 0)
    }
    expect(brightest).toBeGreaterThan(0.3)
    expect(elapsed).toBeCloseTo(strike.duration, 1)
    // The warm-up has long passed: with no strike there is nothing to draw.
    for (let i = 0; i < 3; i++) storm.step(0.1, camera)
    expect([mesh.visible, level.value, cloudFlash.lightningIntensity.value]).toEqual([false, 0, 0])

    // Over the clouds the channel under them is not drawn, only its light in them.
    camera.position.y = 900
    camera.updateMatrixWorld()
    storm.start('ground', camera, { seed: 7, hold: true })
    storm.step(0.016, camera)
    expect(mesh.visible).toBe(false)
    expect(cloudFlash.lightningIntensity.value).toBeGreaterThan(0)
    camera.position.y = 2
    camera.updateMatrixWorld()
    storm.dispose()
  })

  test('strikes by itself, and holds a strike that is asked to stay', () => {
    const storm = new LightningStorm(4)
    for (let i = 0; i < 50 && !storm.strike; i++) storm.step(0.1, camera)
    expect(storm.strike).not.toBeNull()
    const held = storm.start('sheet', camera, { hold: true })
    for (let i = 0; i < 200; i++) storm.step(0.1, camera)
    expect(storm.strike).toBe(held)
    storm.dispose()
  })

  test('leaves with all it owns, and no light in the clouds', () => {
    const storm = new LightningStorm(2)
    const gone: string[] = []
    const { mesh } = storm.bolt
    camera.add(mesh)
    mesh.geometry.addEventListener('dispose', () => gone.push('geometry'))
    mesh.material.addEventListener('dispose', () => gone.push('material'))
    storm.start('crawler', camera, { hold: true })
    storm.step(0.016, camera)
    expect(cloudFlash.lightningIntensity.value).toBeGreaterThan(0)
    storm.dispose()
    expect(gone.sort()).toEqual(['geometry', 'material'])
    expect(mesh.parent).toBeNull()
    expect(cloudFlash.lightningIntensity.value).toBe(0)
  })

  test('does nothing at all while there is no storm', () => {
    for (const kind of STRIKE_KINDS) expect(triggerStormLightning(kind)).toBeNull()
    expect(cloudFlash.lightningIntensity.value).toBe(0)
  })

  test('knows the compass as strikes do', () => {
    const eye = new PerspectiveCamera()
    for (const azimuth of [0, 1, -2, 3]) {
      eye.lookAt(Math.sin(azimuth), 0, -Math.cos(azimuth))
      eye.updateMatrixWorld()
      expect(cameraHeading(eye)).toBeCloseTo(azimuth, 5)
    }
  })
})
