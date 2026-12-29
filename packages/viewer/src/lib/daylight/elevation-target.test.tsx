import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { SiteNode, useInteractive, useScene } from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { Box3, Color, Vector3 } from 'three'
import { DaylightAtmosphere } from '../../components/viewer/daylight-atmosphere'
import {
  type SceneAtmosphereSource,
  useSceneAtmosphere,
} from '../../components/viewer/scene-atmosphere'
import {
  presetInstant,
  solarClockInstant,
  solarClockMinutes,
  solarPosition,
  type TimeTarget,
  timeTargetMinutes,
  transitionTimeOfDay,
  useViewer,
} from '../../index'
import type { DaylightAtmosphereSource } from './look'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'
import { cancelTimeTransition } from './time-transition'

const day = new Date('2026-06-21T12:00:00Z')
const location = { lat: 48.86, lng: 2.35 }
const dusk: TimeTarget = { elevation: -2.5, side: 'setting' }
let previous: ReturnType<typeof useViewer.getState>
let graph: ReturnType<typeof useScene.getState>
let interactive: ReturnType<typeof useInteractive.getState>
let frames: Map<number, FrameRequestCallback>
let timestamp: number
let reduce: boolean
let restore: () => void

/**
 * DaylightAtmosphere builds rooms for the (empty) scene on a real task, so it commits at a
 * wall-clock moment. Start from that same empty build, not the rooms another file left behind.
 */
function clearDaylightRooms() {
  const job = daylightRooms.prepare({
    bounds: new Box3(),
    levels: [],
    zones: [],
    covers: [],
    walls: [],
    openings: [],
    lamps: [],
    virtualLampsOn: false,
  })
  while (!job.advance()) {}
  job.commit()
}

function frame(at: number) {
  timestamp = at
  const pending = [...frames.values()]
  frames.clear()
  for (const callback of pending) callback(at)
}

beforeEach(() => {
  previous = useViewer.getState()
  graph = useScene.getState()
  interactive = useInteractive.getState()
  const keys = [
    'window',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const descriptors = keys.map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  frames = new Map()
  timestamp = 0
  reduce = false
  let nextFrame = 0
  Object.assign(globalThis, {
    window: { matchMedia: () => ({ matches: reduce }) },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback)
      return nextFrame
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const clock = spyOn(performance, 'now').mockImplementation(() => timestamp)
  setSystemTime(day)
  useScene.setState({ nodes: {}, rootNodeIds: [] })
  clearDaylightRooms()
  useViewer.setState({
    daylightSite: { northRotation: 0, ...location },
    timeOfDay: 'golden',
    timeOfDayMinutes: 0,
    skyLive: false,
    transparentBackground: false,
    weather: 'fair',
  })
  restore = () => {
    clock.mockRestore()
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

afterEach(() => {
  cancelTimeTransition()
  restore()
  setSystemTime()
  useViewer.setState(previous, true)
  useScene.setState(graph, true)
  useInteractive.setState(interactive, true)
})

test.each(['rising', 'setting'] as const)(
  '%s elevations resolve on their side of solar noon',
  (side) => {
    const noon = solarClockMinutes(
      presetInstant(day, location.lat, location.lng, 'midday'),
      location.lng,
    )
    const state = useViewer.getState()
    for (const elevation of [-14, -2.5, 6, 35]) {
      const minutes = timeTargetMinutes({ elevation, side })
      expect(side === 'rising' ? minutes < noon : minutes > noon).toBe(true)
      const sun = solarPosition(
        solarClockInstant(day, location.lng, minutes),
        location.lat,
        location.lng,
      )
      expect(Math.abs(sun.elevation - elevation)).toBeLessThan(0.01)
    }
    expect(useViewer.getState()).toBe(state)
    for (const preset of ['dawn', 'midday', 'golden', 'blue', 'night'] as const) {
      expect(timeTargetMinutes(preset)).toBe(
        solarClockMinutes(presetInstant(day, location.lat, location.lng, preset), location.lng),
      )
    }
  },
)

test.each(['rising', 'setting'] as const)(
  '%s polar fallback uses the closest reachable elevation',
  (side) => {
    const lat = 80
    const lng = 18.96
    useViewer.setState({ daylightSite: { lat, lng, northRotation: 0 } })
    for (const month of [5, 11]) {
      const date = new Date(2026, month, 21, 12)
      setSystemTime(date)
      const noon = presetInstant(date, lat, lng, 'midday').getTime()
      // Below the summer minimum; above the winter maximum.
      const elevation = month === 5 ? -2.5 : 6
      const minutes = timeTargetMinutes({ elevation, side })
      expect(Number.isFinite(minutes)).toBe(true)
      const reached = solarPosition(solarClockInstant(date, lng, minutes), lat, lng).elevation
      expect(month === 5 ? reached > elevation : reached < elevation).toBe(true)
      for (let offset = 0; offset <= 720; offset++) {
        const candidate = new Date(noon + (side === 'rising' ? -offset : offset) * 60_000)
        expect(Math.abs(reached - elevation)).toBeLessThanOrEqual(
          Math.abs(solarPosition(candidate, lat, lng).elevation - elevation) + 0.02,
        )
      }
    }
  },
)

test('elevations use graph location, daylightSite override and device fallback in renderer order', () => {
  const site = SiteNode.parse({ id: 'site_elevation', parcel: { originLngLat: [151.21, -33.87] } })
  useScene.setState({ nodes: { [site.id]: site }, rootNodeIds: [site.id] })
  for (const override of [null, { northRotation: 0, ...location }, { northRotation: 0 }]) {
    const device = { lat: 40.71, lng: -74 }
    const point = override ? ('lat' in override ? location : device) : { lat: -33.87, lng: 151.21 }
    useViewer.setState({ daylightSite: override, deviceLocation: device, skyLive: true })
    const minutes = timeTargetMinutes(dusk)
    const sun = solarPosition(solarClockInstant(day, point.lng, minutes), point.lat, point.lng)
    expect(Math.abs(sun.elevation + 2.5)).toBeLessThan(0.01)
    transitionTimeOfDay(dusk, { durationMs: 1000, easing: (t) => t })
    frame(timestamp)
    expect(useViewer.getState().timeOfDayMinutes).toBe(0)
    frame(timestamp + 1000)
    expect(useViewer.getState().timeOfDayMinutes).toBe(minutes)
    useViewer.setState({ timeOfDayMinutes: 0 })
  }
})

test('duration zero, reduced motion and nearby elevations immediately leave a fixed explicit minute', () => {
  const to = timeTargetMinutes(dusk)
  for (const mode of ['zero', 'reduce', 'nearby']) {
    reduce = mode === 'reduce'
    useViewer.setState({
      timeOfDayMinutes: mode === 'nearby' ? to + 0.5 : null,
      skyLive: mode !== 'nearby',
    })
    transitionTimeOfDay(dusk, mode === 'zero' ? { durationMs: 0 } : {})
    expect(useViewer.getState()).toMatchObject({
      timeOfDay: 'golden',
      timeOfDayMinutes: to,
      skyLive: false,
    })
    expect(frames.size).toBe(0)
  }
})

test('elevations take the short route, cancel and restart from the displayed minute', () => {
  const dawn: TimeTarget = { elevation: 6, side: 'rising' }
  const to = timeTargetMinutes(dawn)
  useViewer.setState({ timeOfDayMinutes: 1430 })
  const cancel = transitionTimeOfDay(dawn, { durationMs: 1000, easing: (t) => t })
  frame(200)
  const displayed = (1430 + (to + 10) * 0.2) % 1440
  expect(useViewer.getState().timeOfDayMinutes).toBeCloseTo(displayed)
  cancel()
  frame(400)
  expect(useViewer.getState().timeOfDayMinutes).toBeCloseTo(displayed)
  const duskMinute = timeTargetMinutes(dusk)
  let delta = 0
  transitionTimeOfDay(dusk, {
    durationMs: (value) => {
      delta = value
      return 1000
    },
    easing: (t) => t,
  })
  frame(900)
  expect(delta).toBeCloseTo(duskMinute - displayed - 1440)
  const halfway = (displayed + delta * 0.5 + 1440) % 1440
  expect(useViewer.getState().timeOfDayMinutes).toBeCloseTo(halfway)
  transitionTimeOfDay(dawn, { durationMs: 1000, easing: (t) => t })
  frame(900)
  expect(useViewer.getState().timeOfDayMinutes).toBeCloseTo(halfway)
  expect(frames.size).toBe(1)
  frame(1900)
  expect(useViewer.getState()).toMatchObject({ timeOfDay: 'golden', timeOfDayMinutes: to })
  expect(frames.size).toBe(0)
})

test('a resting -2.5 degree sun keeps lamps on and exposure settles with the live clock off', async () => {
  transitionTimeOfDay(dusk, { durationMs: 0 })
  const minutes = useViewer.getState().timeOfDayMinutes
  let source: SceneAtmosphereSource | null = null
  function Probe() {
    source = useSceneAtmosphere()
    return null
  }
  const renderer = await create(
    <>
      <DaylightAtmosphere />
      <Probe />
    </>,
  )
  try {
    expect(useInteractive.getState().lampDefault).toBe(true)
    expect(daylightUniforms.lampLevel.value).toBeGreaterThan(0.8)
    const direction = source!.sunDirection.clone()
    await renderer.advanceFrames(300, 1 / 30)
    const exposure = source!.exposure
    expect(Number.isFinite(exposure)).toBe(true)
    const switches = spyOn(useInteractive.getState(), 'setLampDefault')
    try {
      setSystemTime(new Date(day.getTime() + 10 * 60_000))
      await act(async () => useViewer.setState({ timeOfDay: 'night' }))
      await renderer.advanceFrames(300, 1 / 30)
      expect(source!.sunDirection.distanceTo(direction)).toBeLessThan(1e-10)
      expect(source!.exposure).toBeCloseTo(exposure, 6)
      expect(useViewer.getState()).toMatchObject({ timeOfDayMinutes: minutes, skyLive: false })
      expect(useInteractive.getState().lampDefault).toBe(true)
      expect(switches).not.toHaveBeenCalled()
    } finally {
      switches.mockRestore()
    }
  } finally {
    await renderer.unmount()
  }
})

test('Ultra relights the day for a viewer or a walk, never for the editor, and leaves no trace', async () => {
  const gains = () => [
    daylightRooms.portalGain.value,
    daylightRooms.bounceGain.value,
    daylightRooms.indoorEnv.value,
    daylightUniforms.ultraWindowGain.value,
    daylightUniforms.ultraCloseLight.value,
    daylightUniforms.emitterDisplay.value,
  ]
  const legacy = gains()
  expect(legacy).toEqual([2.5, 1.5, 0.1, 1, 0, 4])
  useViewer.setState({
    timeOfDay: 'midday',
    timeOfDayMinutes: null,
    skyLive: false,
    renderQuality: 'ultra',
    renderContext: 'editor',
    walkthroughMode: false,
  })
  const renderer = await create(<DaylightAtmosphere />)
  const show = (state: Partial<typeof previous>) => act(async () => useViewer.setState(state))
  try {
    expect(gains()).toEqual(legacy)
    for (const state of [{ renderContext: 'viewer' }, { walkthroughMode: true }] as const) {
      await show(state)
      expect(gains()).toEqual([2.95, 1.35, 0.055, 2.3, 1, 4])
      await show({ renderContext: 'editor', walkthroughMode: false })
      expect(gains()).toEqual(legacy)
    }
    await show({ renderContext: 'viewer', renderQuality: 'high' })
    expect(gains()).toEqual(legacy)
    await show({ renderQuality: 'ultra' })
    expect(gains()).not.toEqual(legacy)
  } finally {
    await renderer.unmount()
  }
  expect(gains()).toEqual(legacy)
})

test('Ultra opens up a dim daylit room around the camera, and gives it back outside', async () => {
  useViewer.setState({
    timeOfDay: 'midday',
    timeOfDayMinutes: null,
    renderQuality: 'high',
    renderContext: 'viewer',
  })
  let source: DaylightAtmosphereSource | null = null
  function Probe() {
    source = useSceneAtmosphere() as DaylightAtmosphereSource | null
    return null
  }
  const bathroom = {
    dayE: 0.24,
    centroid: new Vector3(),
    portals: [
      {
        kind: 0,
        gain: 1,
        width: 1.8,
        height: 1.4,
        center: new Vector3(),
        normal: new Vector3(0, 0, 1),
      },
    ],
  } as unknown as (typeof daylightRooms.rooms)[number]
  const spies = [
    spyOn(daylightRooms, 'meter').mockReturnValue(0.55),
    spyOn(daylightRooms, 'updateSky').mockImplementation(() => {}),
    spyOn(daylightRooms, 'roomIlluminant').mockReturnValue(null),
  ]
  const enclosure = spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({ room: 0, inside: true })
  const renderer = await create(
    <>
      <DaylightAtmosphere />
      <Probe />
    </>,
  )
  const fill = () =>
    daylightUniforms.ultraRoomFill.value.toArray().map((value) => Number(value.toFixed(6)))
  const settle = async (state: Partial<typeof previous> = {}) => {
    await act(async () => useViewer.setState(state))
    // The scene graph is empty: its own rebuild has to be over before the room moves in.
    await renderer.advanceFrames(60, 1 / 60)
    daylightRooms.rooms = [bathroom]
    await renderer.advanceFrames(180, 1 / 60)
    return Math.log2(source!.exposure)
  }
  try {
    const high = await settle()
    expect(fill()).toEqual([0, 0, 0, 0])
    expect((await settle({ renderQuality: 'ultra' })) - high).toBeCloseTo(0.6, 5)
    expect(daylightUniforms.emitterExpInv.value).toBeCloseTo(1 / source!.exposure, 8)
    expect(fill()).toEqual([0, 0, 3.25, 2])
    enclosure.mockReturnValue({ room: 0, inside: false })
    await settle()
    expect(fill()).toEqual([0, 0, 0, 0])
    enclosure.mockReturnValue({ room: 0, inside: true })
    expect(await settle({ renderQuality: 'high' })).toBeCloseTo(high, 5)
    await settle({ renderQuality: 'ultra' })
  } finally {
    await renderer.unmount()
    for (const spy of [...spies, enclosure]) spy.mockRestore()
    daylightRooms.rooms = []
  }
  expect(fill()).toEqual([0, 0, 0, 0])
})

test.each([2, 60])(
  'atmosphere applies changed room metering over about 350 ms of rendered time at %i fps',
  async (fps) => {
    let source: DaylightAtmosphereSource | null = null
    function Probe() {
      source = useSceneAtmosphere() as DaylightAtmosphereSource | null
      return null
    }
    const enclosure = spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({
      room: -1,
      inside: false,
    })
    const viewed = spyOn(daylightRooms, 'viewedMeter').mockReturnValue({
      sceneE: 8,
      roomsE: 0,
      illuminant: new Color(1, 0.3, 0.1),
    })
    const renderer = await create(
      <>
        <DaylightAtmosphere />
        <Probe />
      </>,
    )
    try {
      await renderer.advanceFrames(120, 1 / 60)
      const beforeExposure = source!.exposure
      const beforeBalance = source!.whiteBalance.clone()
      viewed.mockReturnValue({ sceneE: 0.1, roomsE: 0.1, illuminant: new Color(0.1, 0.4, 1) })
      await renderer.advanceFrames(1, 30) // wake after a long on-demand idle
      const firstExposure = source!.exposure
      const firstBalance = source!.whiteBalance.clone()
      const invalidate = spyOn((renderer.scene.instance as any).__r3f.root.getState(), 'invalidate')
      await renderer.advanceFrames(Math.ceil(0.35 / Math.min(0.1, 1 / fps)), 1 / fps)
      expect(invalidate).toHaveBeenCalled()
      invalidate.mockRestore()
      const exposure = source!.exposure
      const balance = source!.whiteBalance.clone()
      const lampView = daylightRooms.lampView.value as number
      expect(Math.abs(exposure - beforeExposure)).toBeGreaterThan(1)
      expect(balance.distanceTo(beforeBalance)).toBeGreaterThan(0.1)
      await renderer.advanceFrames(180, 1 / 60)
      expect(Math.abs(Math.log2(firstExposure / source!.exposure))).toBeGreaterThan(0.01)
      expect(firstBalance.distanceToSquared(source!.whiteBalance)).toBeGreaterThan(1e-5)
      expect(Math.abs(Math.log2(exposure / source!.exposure))).toBeLessThan(0.01)
      expect(balance.distanceToSquared(source!.whiteBalance)).toBeLessThan(1e-5)
      expect(Math.abs(lampView - (daylightRooms.lampView.value as number))).toBeLessThan(0.005)
    } finally {
      await renderer.unmount()
      enclosure.mockRestore()
      viewed.mockRestore()
    }
  },
)

test('the live atmosphere meters the PMREM sky at winter noon and eases through a doorway', async () => {
  setSystemTime(new Date(2026, 11, 12, 12))
  useViewer.setState({ timeOfDay: 'midday', timeOfDayMinutes: null })
  let source: DaylightAtmosphereSource | null = null
  function Probe() {
    source = useSceneAtmosphere() as DaylightAtmosphereSource | null
    return null
  }
  const enclosure = spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({
    room: -1,
    inside: false,
  })
  const renderer = await create(
    <>
      <DaylightAtmosphere />
      <Probe />
    </>,
  )
  try {
    await renderer.advanceFrames(180, 1 / 60)
    expect(source!.elevation).toBeCloseTo(18.1, 1)
    expect(source!.exposure).toBeCloseTo(1.465, 2)
    await act(async () =>
      useViewer.setState({ daylightSite: { lat: 25.2, lng: 55.27, northRotation: 0 } }),
    )
    await renderer.advanceFrames(180, 1 / 60)
    expect(source!.elevation).toBeCloseTo(41.73, 1)
    expect(source!.exposure).toBeCloseTo(1.081, 2)
    const meter = spyOn(daylightRooms, 'meter').mockReturnValue(0.35)
    const illuminant = spyOn(daylightRooms, 'roomIlluminant').mockReturnValue(null)
    try {
      enclosure.mockReturnValue({ room: 0, inside: true })
      await renderer.advanceFrames(1, 1 / 60)
      expect(daylightUniforms.cameraOutside.value).toBeGreaterThan(0)
      expect(daylightUniforms.cameraOutside.value).toBeLessThan(1)
      const first = source!.exposure
      await renderer.advanceFrames(180, 1 / 60)
      expect(daylightUniforms.cameraOutside.value).toBeCloseTo(0, 4)
      expect(source!.exposure).toBeGreaterThan(first)
      expect(source!.exposure).toBeCloseTo(2 ** 1.68, 5)
      expect(daylightUniforms.emitterExpInv.value).toBeCloseTo(2 ** -1.68, 5)
      meter.mockReturnValue(0.8)
      await renderer.advanceFrames(180, 1 / 60)
      expect(source!.exposure).toBeCloseTo(2 ** 1.04, 5)
    } finally {
      meter.mockRestore()
      illuminant.mockRestore()
    }
  } finally {
    await renderer.unmount()
    enclosure.mockRestore()
  }
})
