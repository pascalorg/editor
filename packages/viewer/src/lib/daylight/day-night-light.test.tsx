import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { useInteractive, useScene } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import type { Vector3 } from 'three'
import { DayNightCycle } from '../../components/viewer/day-night-cycle'
import { DaylightAtmosphere } from '../../components/viewer/daylight-atmosphere'
import { useSceneAtmosphere } from '../../components/viewer/scene-atmosphere'
import useViewer from '../../store/use-viewer'
import { CYCLE_SPEED, dayNightClock, SUN_STEP_S } from './day-night-clock'
import type { DaylightAtmosphereSource } from './look'
import { daylightRooms } from './rooms'
import { solarClockInstant, solarLight } from './solar'
import { timeTargetMinutes } from './time-transition'

const site = { lat: 48.86, lng: 2.35 }
const stores = [useViewer, useScene, useInteractive] as const
let before: unknown[]
let actEnvironment: PropertyDescriptor | undefined
beforeEach(() => {
  before = stores.map((store) => store.getState())
  actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  globalThis.cancelAnimationFrame ??= () => {}
  useScene.setState({ nodes: {}, rootNodeIds: [] })
  daylightRooms.rooms = []
  daylightRooms.resetGI()
  ;(daylightRooms as unknown as { lastSky: unknown }).lastSky = null
  useViewer.setState({
    daylightSite: { northRotation: 0, ...site },
    timeOfDay: 'golden',
    timeOfDayMinutes: 600,
    skyLive: false,
    dayNightCycle: false,
    transparentBackground: false,
    weather: 'storm',
    renderQuality: 'ultra',
    renderContext: 'viewer',
  })
})
afterEach(() => {
  stores.forEach((store, i) => {
    store.setState(before[i] as never, true)
  })
  daylightRooms.rooms = []
  daylightRooms.resetGI()
  ;(daylightRooms as unknown as { lastSky: unknown }).lastSky = null
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

type Day = {
  source: DaylightAtmosphereSource
  /** How often the rooms were lit again, along with the capture of the sky. */
  relit: () => number
  frames: (count: number, delta?: number) => Promise<void>
  set: (change: () => void) => Promise<void>
}
async function runningDay(run: (day: Day) => Promise<void>) {
  let source: DaylightAtmosphereSource | null = null
  function Probe() {
    source = useSceneAtmosphere() as DaylightAtmosphereSource | null
    // What a draw would find: a reflection taken of a new time in the old light is taken twice.
    useFrame(() => {
      const { dayNightCycle, timeOfDayMinutes } = useViewer.getState()
      if (dayNightCycle)
        expect(source!.elevation).toBeCloseTo(sunAt(timeOfDayMinutes!).elevation, 6)
    }, 8)
    return null
  }
  const updateSky = spyOn(daylightRooms, 'updateSky').mockImplementation(() => {})
  const renderer = await create(
    <>
      <DayNightCycle />
      <DaylightAtmosphere />
      <Probe />
    </>,
  )
  try {
    await act(async () => useViewer.getState().setDayNightCycle(true))
    await run({
      source: source!,
      relit: () => updateSky.mock.calls.length,
      frames: async (count, delta = 1 / 60) => {
        for (let i = 0; i < count; i++)
          await act(async () => void (await renderer.advanceFrames(1, delta)))
      },
      set: (change) => act(async () => change()),
    })
  } finally {
    await renderer.unmount()
    updateSky.mockRestore()
  }
}
const sunAt = (minutes: number) =>
  solarLight(solarClockInstant(new Date(), site.lng, minutes), site.lat, site.lng, 0)
const expectSun = (shown: Vector3, minutes: number) =>
  expect(shown.distanceTo(sunAt(minutes).direction)).toBeLessThan(1e-6)

test('the running day relights in steps, and holds the sun of its shadows in between', async () => {
  await runningDay(async ({ source, relit, frames }) => {
    await frames(1)
    const start = relit()
    const suns = new Set<string>()
    for (let i = 0; i < 120; i++) {
      await frames(1)
      suns.add(source.sunDirection.toArray().join())
      // The light is always that of the time in the store, by which the reflections go.
      expectSun(source.sunDirection, useViewer.getState().timeOfDayMinutes!)
    }
    const steps = relit() - start
    expect(steps).toBeGreaterThan(5)
    expect(steps).toBeLessThanOrEqual(2 / SUN_STEP_S)
    expect(suns.size).toBeLessThanOrEqual(steps + 1)
    // The sky itself has run on with every frame.
    expect(dayNightClock.minutes).toBeCloseTo(600 + (121 / 60) * CYCLE_SPEED, 6)
  })
})

test('pausing between two steps lights the scene for the exact time, once', async () => {
  await runningDay(async ({ source, relit, frames, set }) => {
    await frames(20)
    const reached = dayNightClock.minutes!
    expect(reached).not.toBe(useViewer.getState().timeOfDayMinutes!)
    const lit = relit()
    await set(() => useViewer.getState().toggleDayNightCycle())
    expect(useViewer.getState()).toMatchObject({ dayNightCycle: false, timeOfDayMinutes: reached })
    expect(relit()).toBe(lit + 1)
    expectSun(source.sunDirection, reached)
    await frames(60)
    expect(relit()).toBe(lit + 1)
  })
})

test('a time, a preset or weather picked during a step shows at once', async () => {
  await runningDay(async ({ source, relit, frames, set }) => {
    const { setTimeOfDay, setTimeOfDayMinutes, setWeather, setDayNightCycle } = useViewer.getState()
    await frames(5)
    let lit = relit()
    await set(() => setWeather('fair'))
    expect(relit()).toBe(++lit)
    expect(useViewer.getState().dayNightCycle).toBe(true)
    await set(() => setTimeOfDayMinutes(725))
    expect(relit()).toBe(++lit)
    expectSun(source.sunDirection, 725)
    await set(() => setDayNightCycle(true))
    await frames(5)
    lit = relit()
    await set(() => setTimeOfDay('midday'))
    expect(relit()).toBe(lit + 1)
    expect(useViewer.getState()).toMatchObject({ timeOfDay: 'midday', timeOfDayMinutes: null })
    expect(source.elevation).toBeCloseTo(sunAt(720).elevation, 0)
  })
})

test('the exposure moves once for each sun at most, and is exact once the day is paused', async () => {
  await runningDay(async ({ source, frames, set }) => {
    await frames(180)
    let { exposure } = source
    let moved = 0
    for (let i = 0; i < 120; i++) {
      await frames(1)
      if (source.exposure !== exposure) moved++
      exposure = source.exposure
    }
    // Each time has the mirrors and the water draw the scene again.
    expect(moved).toBeLessThanOrEqual(2 / SUN_STEP_S)
    await set(() => useViewer.getState().toggleDayNightCycle())
    await frames(180)
    const paused = source.exposure
    const { timeOfDayMinutes, setTimeOfDayMinutes } = useViewer.getState()
    await set(() => setTimeOfDayMinutes(300))
    await frames(180)
    expect(source.exposure).not.toBeCloseTo(paused, 1)
    await set(() => setTimeOfDayMinutes(timeOfDayMinutes))
    await frames(180)
    expect(source.exposure).toBeCloseTo(paused, 6)
  })
})

test('at dusk the exposure moves along with the sun, and not after it', async () => {
  // A storm would have the meter at its limit by then.
  const timeOfDayMinutes = timeTargetMinutes({ elevation: 3, side: 'setting' })
  useViewer.setState({ timeOfDayMinutes, weather: 'fair' })
  await runningDay(async ({ source, frames }) => {
    await frames(30)
    const start = source.exposure
    let last = { minutes: useViewer.getState().timeOfDayMinutes, exposure: start }
    for (let i = 0; i < 60; i++) {
      await frames(1)
      const now = { minutes: useViewer.getState().timeOfDayMinutes, exposure: source.exposure }
      if (now.exposure !== last.exposure) expect(now.minutes).not.toBe(last.minutes)
      last = now
    }
    expect(Math.log2(last.exposure / start)).toBeGreaterThan(0.2)
  })
})
