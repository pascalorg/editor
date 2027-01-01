import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { useInteractive, useScene } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement, Fragment } from 'react'
import {
  Box3,
  BoxGeometry,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Vector2,
  Vector3,
} from 'three'
import { DayNightCycle } from '../../components/viewer/day-night-cycle'
import { DaylightAtmosphere } from '../../components/viewer/daylight-atmosphere'
import useViewer from '../../store/use-viewer'
import { dayNightClock } from './day-night-clock'
import { daylightBalance } from './daylight-balance'
import { IndoorEyeAdaptation, windowViewCoverage } from './indoor-eye-adaptation'
import { ENV_INTENSITY, indoorEV, meterEV } from './photometry'
import { daylightRooms, RoomLighting, type RoomSceneInput } from './rooms'
import { daylightUniforms } from './runtime'
import { createDaylightSky, WEATHER_COVER } from './sky'
import { solarClockInstant, solarLight } from './solar'
import { windowAdaptation, windowGlare, windowGlareShare, windowInView } from './window-radiance'

type Vec = [number, number, number]
type Point = [number, number]
const material = new MeshBasicMaterial()
function box(min: Vec, max: Vec, glass = false) {
  const size = max.map((v, i) => v - min[i]!) as Vec
  const mesh = new Mesh(new BoxGeometry(...size), material)
  mesh.position.set(...(min.map((v, i) => v + size[i]! / 2) as Vec))
  if (glass) mesh.userData.slotId = 'glass'
  mesh.updateMatrixWorld(true)
  return mesh
}

/** Outlines at z ≥ 0 under one ceiling, with a 1.5 × 1.2 m window at x = 2.5 in the wall z = 0. */
function house(outlines: Point[][], group?: string): RoomSceneInput {
  const points = outlines.flat()
  const [width, depth] = [0, 1].map((k) => Math.max(...points.map((p) => p[k]!))) as Point
  return {
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(width, 2.7, depth)),
    levels: [{ y: 0, building: 0 }],
    zones: outlines.map((polygon, i) => ({ id: `room-${i}`, levelIndex: 0, polygon, group })),
    covers: [{ object: box([-0.2, 2.7, -0.2], [width + 0.2, 2.9, depth + 0.2]), kind: 'ceiling' }],
    walls: [
      box([0, 0, -0.1], [1.75, 2.7, 0]),
      box([3.25, 0, -0.1], [width, 2.7, 0]),
      box([1.75, 0, -0.1], [3.25, 1, 0]),
      box([1.75, 2.2, -0.1], [3.25, 2.7, 0]),
      box([0, 0, depth], [width, 2.7, depth + 0.1]),
      box([-0.1, 0, 0], [0, 2.7, depth]),
      box([width, 0, 0], [width + 0.1, 2.7, depth]),
    ].map((object) => ({ object, levelIndex: 0 })),
    openings: [
      { object: box([1.75, 1, -0.06], [3.25, 2.2, -0.04], true), kind: 'window', id: 'window' },
    ],
    lamps: [],
    virtualLampsOn: false,
  }
}
const ROOM: Point[] = [
  [0, 0],
  [5, 0],
  [5, 4.4],
  [0, 4.4],
]
function build(input: RoomSceneInput) {
  const rooms = new RoomLighting()
  rooms.build(input)
  return rooms
}
const rooms = build(house([ROOM]))
const pane = rooms.rooms[0]!.portals[0]!

/** A camera at `eye` that looks at `target`, as posed before a frame: its matrices are stale. */
function look(eye: Vec, target: Vec, fov = 60, aspect = 16 / 9) {
  const camera = new PerspectiveCamera(fov, aspect, 0.1, 100)
  camera.position.set(...eye)
  camera.lookAt(...target)
  return camera
}
const facing = (distance: number, fov?: number) =>
  look([2.5, 1.6, distance - 0.05], [2.5, 1.6, -1], fov)
const coverageAt = (distance: number, fov?: number) =>
  windowViewCoverage(rooms, 0, facing(distance, fov))

/** A room at 12:18: the exposure its capture recorded, and what the sky of that hour meters at. */
const ROOM_EV = Math.log2(4.717)
const sun = solarLight(
  solarClockInstant(new Date('2026-12-22T00:00:00Z'), 147.33, 738),
  -42.88,
  147.33,
  0,
)
const NOON_E = 5.45
const skyLevel = (stops: number) => {
  const sky = createDaylightSky()
  sky.update(sun, WEATHER_COVER.fair)
  const { r, g, b } = sky.radianceCpu(new Vector3(0, Math.sin(0.1), -Math.cos(0.1)))
  const gain = daylightBalance(sun.elevation, true).windowGain
  const seen = gain + (1 - gain) * Number(windowAdaptation.value)
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) * ENV_INTENSITY * seen * 2 ** (ROOM_EV + stops)
}

type View = Parameters<IndoorEyeAdaptation['update']>[1]
const noon = (camera: PerspectiveCamera, view: Partial<View> = {}): View => ({
  ultra: true,
  room: 0,
  camera,
  ev: ROOM_EV,
  outdoorE: NOON_E,
  delta: 1 / 60,
  ...view,
})
/** Where the eye rests after three seconds of that view. */
function rest(view: View, eye = new IndoorEyeAdaptation()) {
  let result = eye.update(rooms, view)
  for (let i = 0; i < 180; i++) result = eye.update(rooms, view)
  return result
}

const { emitterExpInv } = daylightUniforms
const exposure = emitterExpInv.value
const outside = daylightUniforms.cameraOutside.value
afterEach(() => {
  daylightUniforms.cameraOutside.value = outside
  windowAdaptation.value = 0
  windowGlare.value = 0
  windowInView.value = 1
  emitterExpInv.value = exposure
})

describe('the share of the view a window fills', () => {
  /** The same integral, counted ray by ray through the frame. */
  function counted(camera: PerspectiveCamera, size = 240) {
    camera.updateMatrixWorld()
    const { center, normal, width, height } = pane
    const across = new Vector3(normal.z, 0, -normal.x)
    const ray = new Vector3()
    let [seen, all] = [0, 0]
    for (let i = 0; i < size; i++)
      for (let j = 0; j < size; j++) {
        const at = new Vector2(((i + 0.5) / size) * 2 - 1, ((j + 0.5) / size) * 2 - 1)
        const weight = (1 - 0.6 * at.x ** 2) * (1 - 0.6 * at.y ** 2)
        all += weight
        ray.set(at.x, at.y, 0.5).unproject(camera).sub(camera.position)
        const t = center.clone().sub(camera.position).dot(normal) / ray.dot(normal)
        if (!(t > 0)) continue
        const hit = ray.multiplyScalar(t).add(camera.position).sub(center)
        if (Math.abs(hit.dot(across)) < width / 2 && Math.abs(hit.y) < height / 2) seen += weight
      }
    return seen / all
  }

  test('is what counting rays gives, off centre, cut by the frame and beside the camera', () => {
    const views: [Vec, Vec, number][] = [
      [[2.5, 1.6, 3], [2.5, 1.6, 0], 60],
      [[0.6, 1.7, 3.6], [3, 1.4, 0], 58.73],
      [[2.1, 1.2, 0.9], [3.2, 2, 0], 75],
      // Part of the glass is behind the camera.
      [[1.9, 1.6, 0.15], [4.9, 1.5, 0.05], 90],
      [[3.4, 1.6, 0.4], [0.5, 1.6, 0.1], 50],
    ]
    for (const [eye, target, fov] of views) {
      const camera = look(eye, target, fov)
      const share = counted(camera)
      expect(share).toBeGreaterThan(0.05)
      expect(windowViewCoverage(rooms, 0, camera)).toBeCloseTo(share, 2)
    }
  })

  test('is small across the room, most of the frame at 1.2 m and all of it at 0.5 m', () => {
    expect(coverageAt(3)).toBeGreaterThan(0.1)
    for (const fov of [50, 60, 75]) expect(coverageAt(3, fov)).toBeLessThan(0.22)
    expect(coverageAt(1.2)).toBeGreaterThan(0.6)
    expect(coverageAt(0.5)).toBeCloseTo(1, 6)
  })

  test('grows without a step on the way there, and fades as the head turns away', () => {
    let last = coverageAt(3)
    for (let distance = 2.98; distance > 0.3; distance -= 0.02) {
      const now = coverageAt(distance)
      expect(now).toBeGreaterThanOrEqual(last - 1e-9)
      expect(now - last).toBeLessThan(0.03)
      last = now
    }
    let centred = 0
    for (let degrees = 0; degrees <= 180; degrees += 2) {
      const angle = (degrees * Math.PI) / 180
      const at: Vec = [2.5 + Math.sin(angle), 1.6, 1.2 - Math.cos(angle)]
      const now = windowViewCoverage(rooms, 0, look([2.5, 1.6, 1.2], at))
      if (degrees === 0) centred = now
      else expect(Math.abs(now - last)).toBeLessThan(0.04)
      // A flat frame stretches what leaves its centre: the first degrees add a little.
      expect(now).toBeLessThan(1.02 * centred)
      if (degrees > 20) expect(now).toBeLessThanOrEqual(last)
      if (degrees >= 100) expect(now).toBe(0)
      last = now
    }
  })

  test('is nothing behind the corner of the room, outdoors or without perspective', () => {
    const corner = build(
      house([
        [
          [0, 0],
          [5, 0],
          [5, 4.4],
          [3.6, 4.4],
          [3.6, 1.2],
          [0, 1.2],
        ],
      ]),
    )
    const eye: Vec = [4.4, 1.6, 4]
    // Straight at the window, whose wall the inner corner hides.
    expect(windowViewCoverage(corner, 0, look(eye, [1.9, 1.6, 0], 25))).toBeLessThan(
      0.5 * windowViewCoverage(rooms, 0, look(eye, [1.9, 1.6, 0], 25)),
    )
    expect(windowViewCoverage(rooms, -1, facing(0.5))).toBe(0)
    const plan = new OrthographicCamera(-1, 1, 1, -1) as unknown as PerspectiveCamera
    plan.position.set(2.5, 1.6, 1)
    expect(windowViewCoverage(rooms, 0, plan)).toBe(0)
  })

  test('counts the windows of the whole open plan, and no doorway to another room', () => {
    const halves: Point[][] = [
      [
        [0, 0],
        [5, 0],
        [5, 1.4],
        [0, 1.4],
      ],
      [
        [0, 1.4],
        [5, 1.4],
        [5, 4.4],
        [0, 4.4],
      ],
    ]
    const camera = facing(2)
    const whole = windowViewCoverage(rooms, 0, camera)
    expect(windowViewCoverage(build(house(halves, 'open')), 1, camera)).toBeCloseTo(whole, 6)
    const apart = build(house(halves))
    expect(apart.rooms[1]!.portals.some(({ kind }) => kind === 1)).toBe(true)
    expect(windowViewCoverage(apart, 1, camera)).toBe(0)
  })
})

describe('the eye of someone in front of a sunlit window, in Ultra', () => {
  test('stays with the room from 3 m away: it is bright and the sky dazzles', () => {
    for (const fov of [50, 60, 75])
      expect(rest(noon(facing(3, fov)))).toEqual({ stops: 0, settled: true })
    expect(windowAdaptation.value).toBe(0)
    // Far past display white, where the bloom takes over.
    expect(skyLevel(0)).toBeGreaterThan(1.7)
    windowGlare.value = 1
    daylightUniforms.cameraOutside.value = 0
    expect(windowGlareShare()).toBe(1)
  })

  test('takes to the window at 0.5 m: the sky comes down below display white', () => {
    const { stops, settled } = rest(noon(facing(0.5)))
    expect(settled).toBe(true)
    expect(stops).toBeLessThan(-1.5)
    expect(windowAdaptation.value).toBe(1)
    windowGlare.value = 1
    daylightUniforms.cameraOutside.value = 0
    expect(windowGlareShare()).toBe(0)
    expect(skyLevel(stops)).toBeLessThan(1)
    // The room is dark around it, not black, and the exposure not lower than out there.
    expect(ROOM_EV + stops).toBeGreaterThan(meterEV(NOON_E))
  })

  test('follows a walk to the window smoothly, and the way back', () => {
    const eye = new IndoorEyeAdaptation()
    let last = 0
    const walk = (from: number, to: number) => {
      const steps = Math.round(Math.abs(to - from) * 60)
      const seen: number[] = []
      for (let i = 0; i <= steps; i++) {
        const { stops } = eye.update(rooms, noon(facing(from + ((to - from) * i) / steps)))
        expect(Math.abs(stops - last)).toBeLessThan(0.1)
        last = stops
        seen.push(stops)
      }
      return seen
    }
    const there = walk(3, 0.5)
    expect(there).toEqual(there.toSorted((a, b) => b - a))
    expect(there.at(-1)).toBeLessThan(-1.5)
    rest(noon(facing(0.5)), eye)
    const back = walk(0.5, 3)
    expect(back).toEqual(back.toSorted((a, b) => a - b))
    expect(rest(noon(facing(3)), eye).stops).toBe(0)
  })

  test('returns to the room when the camera turns away, and stays there at night', () => {
    const away = look([2.5, 1.6, 0.45], [2.5, 1.6, 4])
    expect(rest(noon(away)).stops).toBe(0)
    windowGlare.value = 1
    daylightUniforms.cameraOutside.value = 0
    // A lamp or a patch of sun is all there is to see that way, and neither is a window.
    expect(windowGlareShare()).toBe(0)
    const night = { outdoorE: 0.04, ev: Math.log2(1.196) }
    expect(rest(noon(facing(0.5), night)).stops).toBe(0)
  })

  test('is dazzled as the window turns into view, without a jump, and never in a room without', () => {
    windowGlare.value = 1
    daylightUniforms.cameraOutside.value = 0
    const eye = new IndoorEyeAdaptation()
    const pan = (degrees: number) => {
      const angle = (degrees * Math.PI) / 180
      return look([2.5, 1.6, 3], [2.5 + Math.sin(angle), 1.6, 3 + Math.cos(angle)])
    }
    const seen: number[] = []
    // Half a turn in 1.5 s, from the wall behind to the window.
    for (let i = 0; i <= 90; i++) {
      eye.update(rooms, noon(pan(i * 2)))
      seen.push(windowGlareShare())
    }
    expect(seen[0]).toBe(0)
    expect(seen).toEqual(seen.toSorted((a, b) => a - b))
    for (let i = 1; i < seen.length; i++) expect(seen[i]! - seen[i - 1]!).toBeLessThan(0.15)
    const { settled } = rest(noon(pan(180)), eye)
    expect([windowGlareShare(), settled]).toEqual([1, true])

    const walled = { rooms: [{ ...rooms.rooms[0]!, portals: [] }], roomAt: () => 0 }
    for (let i = 0; i < 180; i++) eye.update(walled, noon(facing(3)))
    expect(windowGlareShare()).toBe(0)
  })

  test('never moves while the outdoors is no brighter than the room, whatever fills the view', () => {
    for (const outdoorE of [0.04, 0.2, 0.7, 1.4, 3, 6])
      for (const ratio of [1, 1.2, 2, 8]) {
        const metered = indoorEV(outdoorE * ratio)
        // An Ultra day opens up a dim room, by 0.6 stops at the most (see `openDimRoom`).
        const ev = metered + 0.6 * MathUtils.smoothstep(metered, 0.95, 1.3)
        expect(rest(noon(facing(0.5), { outdoorE, ev })).stops).toBe(0)
      }
  })

  test('moves less, and for a smaller share, the closer the room is to the outdoors', () => {
    // Stops the outdoors is brighter by. In proportion, each would keep the share of the last.
    const shares = [2.7, 2, 1.5, 1, 0.6].map((gap) => {
      const { stops } = rest(noon(facing(0.5), { ev: meterEV(NOON_E) + gap }))
      return -stops / gap
    })
    expect(shares[0]).toBeCloseTo(0.8, 6)
    expect(shares[1]).toBeCloseTo(0.8, 6)
    for (let i = 2; i < shares.length; i++) expect(shares[i]!).toBeLessThan(shares[i - 1]! - 0.05)
    expect(shares.at(-1)).toBeLessThan(0.02)
    // Nor does the window dazzle whoever stands at it, however little their eye had to adapt.
    windowGlare.value = 1
    daylightUniforms.cameraOutside.value = 0
    for (const gap of [2.7, 1.5, 1, 0.6]) {
      rest(noon(facing(0.5), { ev: meterEV(NOON_E) + gap }))
      expect(windowGlareShare()).toBe(0)
    }
  })

  test('leaves the glazed Burj suites as they are: they meter almost like the outdoors', () => {
    windowGlare.value = 1
    daylightUniforms.cameraOutside.value = 0
    // Exposures recorded for 03-interior-rich and 04-closeup-materials, at 16:12 in Dubai.
    for (const recorded of [1.723, 2.551])
      for (const distance of [0.5, 3]) {
        const suite = { ev: Math.log2(recorded), outdoorE: 1.04 }
        expect(rest(noon(facing(distance), suite)).stops).toBe(0)
        expect(windowGlareShare()).toBeLessThan(0.01)
      }
  })

  test('does nothing in the other tiers, at once', () => {
    const eye = new IndoorEyeAdaptation()
    expect(rest(noon(facing(0.5), { ultra: false }), eye)).toEqual({ stops: 0, settled: true })
    expect(rest(noon(facing(0.5)), eye).stops).toBeLessThan(-1.5)
    const left = eye.update(rooms, noon(facing(0.5), { ultra: false }))
    expect(left).toEqual({ stops: 0, settled: true })
    expect(windowAdaptation.value).toBe(0)
  })

  test.each([10, 30, 60, 144])('settles in 0.65 s at %i fps, then rests', (fps) => {
    const eye = new IndoorEyeAdaptation()
    const time = (distance: number) => {
      const view = noon(facing(distance), { delta: 1 / fps })
      let frames = 1
      while (!eye.update(rooms, view).settled) frames++
      const at = Number(windowAdaptation.value)
      for (let i = 0; i < 300; i++) expect(eye.update(rooms, view).settled).toBe(true)
      expect(Number(windowAdaptation.value)).toBe(at)
      return frames / fps
    }
    const toBright = time(0.5)
    const toDark = time(3)
    expect(toBright).toBeGreaterThan(0.35)
    expect(toBright).toBeLessThanOrEqual(0.5)
    expect(toDark).toBeGreaterThan(toBright)
    expect(toDark).toBeLessThanOrEqual(0.7)
  })
})

describe('the daylight atmosphere', () => {
  const stores = [useViewer, useScene, useInteractive]
  const browser = {
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  }
  let before: unknown[]
  let globals: [string, PropertyDescriptor | undefined][]
  beforeEach(() => {
    before = stores.map((store) => store.getState())
    globals = Object.keys(browser).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ])
    Object.assign(globalThis, browser)
  })
  afterEach(() => {
    for (const [i, store] of stores.entries()) store.setState(before[i] as never, true)
    for (const [key, descriptor] of globals)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    daylightRooms.build({ ...house([ROOM]), zones: [], covers: [], walls: [], openings: [] })
  })

  /** Exposure at 3 m, at 0.5 m and back, and the frames asked for on arrival and at rest. */
  async function atmosphere(renderQuality: 'ultra' | 'high' | 'medium' | 'low') {
    useScene.setState({ nodes: {}, rootNodeIds: [] })
    useViewer.setState({
      renderQuality,
      renderContext: 'viewer',
      daylightSite: { northRotation: 0, lat: -42.88, lng: 147.33 },
      timeOfDayMinutes: 738,
      skyLive: false,
      transparentBackground: false,
      weather: 'fair',
    })
    let camera!: PerspectiveCamera
    let invalidated = 0
    const renderer = await create(createElement(DaylightAtmosphere), {
      onCreated: (state) => {
        camera = state.camera as PerspectiveCamera
        const { invalidate } = state
        state.set({
          invalidate: (...args) => {
            invalidated++
            invalidate(...args)
          },
        })
      },
    })
    daylightRooms.build(house([ROOM]))
    const at = async (distance: number) => {
      const pose = facing(distance)
      camera.position.copy(pose.position)
      camera.quaternion.copy(pose.quaternion)
      camera.fov = pose.fov
      camera.aspect = pose.aspect
      invalidated = 0
      await renderer.advanceFrames(10, 1 / 60)
      const easing = invalidated
      await renderer.advanceFrames(150, 1 / 60)
      invalidated = 0
      await renderer.advanceFrames(30, 1 / 60)
      return { ev: -Math.log2(Number(emitterExpInv.value)), easing, resting: invalidated }
    }
    const [far, near, back] = [await at(3), await at(0.5), await at(3)]
    await renderer.unmount()
    return { far, near, back }
  }

  test('brings an Ultra exposure down at the window and back, and asks for frames only then', async () => {
    const { far, near, back } = await atmosphere('ultra')
    expect(near.ev - far.ev).toBeLessThan(-1)
    expect(back.ev).toBeCloseTo(far.ev, 6)
    for (const { easing } of [near, back]) expect(easing).toBe(10)
    for (const { resting } of [far, near, back]) expect(resting).toBe(0)
  })

  test.each(['high', 'medium', 'low'] as const)(
    'exposes for the room alone in %s, wherever the camera stands',
    async (quality) => {
      const { far, near } = await atmosphere(quality)
      expect(near.ev).toBe(far.ev)
      expect(near.easing).toBe(0)
      expect(windowAdaptation.value).toBe(0)
    },
  )

  /** A running day from `minutes` on, seen from in front of the window. */
  async function runningDay(minutes: number, distance: number) {
    useScene.setState({ nodes: {}, rootNodeIds: [] })
    useViewer.setState({
      renderQuality: 'ultra',
      renderContext: 'viewer',
      daylightSite: { northRotation: 0, lat: -42.88, lng: 147.33 },
      timeOfDayMinutes: minutes,
      dayNightCycle: false,
      transparentBackground: false,
      weather: 'fair',
    })
    let camera!: PerspectiveCamera
    const day = [DayNightCycle, DaylightAtmosphere].map((part, key) => createElement(part, { key }))
    const renderer = await create(createElement(Fragment, null, day), {
      onCreated: (state) => {
        camera = state.camera as PerspectiveCamera
        const pose = facing(distance)
        camera.position.copy(pose.position)
        camera.quaternion.copy(pose.quaternion)
      },
    })
    daylightRooms.build(house([ROOM]))
    expect(daylightRooms.isEnclosedAt(camera.position).inside).toBe(true)
    await renderer.advanceFrames(150, 1 / 60)
    useViewer.getState().setDayNightCycle(true)
    return { camera, renderer }
  }

  test('rests between the suns of a running day, as mirrors draw each exposure again', async () => {
    const { renderer } = await runningDay(1050, 1.2)
    await renderer.advanceFrames(60, 1 / 60)
    let moved = 0
    for (let i = 0; i < 180; i++) {
      const last = emitterExpInv.value
      await renderer.advanceFrames(1, 1 / 60)
      if (!dayNightClock.stepped && emitterExpInv.value !== last) moved++
    }
    await renderer.unmount()
    expect(moved).toBeLessThan(18)
  })

  test('eases through a doorway of a running day, on the frame of a new sun too', async () => {
    const stepped = new Set<boolean>()
    for (let frame = 0; frame < 12; frame++) {
      const { camera, renderer } = await runningDay(738, 3)
      await renderer.advanceFrames(30 + frame, 1 / 60)
      const ev = () => -Math.log2(Number(emitterExpInv.value))
      const inside = ev()
      camera.position.z = -6
      await renderer.advanceFrames(1, 1 / 60)
      stepped.add(dayNightClock.stepped)
      const first = ev()
      await renderer.advanceFrames(150, 1 / 60)
      const outside = ev()
      await renderer.unmount()
      expect(outside - inside).toBeLessThan(-1)
      expect((first - inside) / (outside - inside)).toBeLessThan(0.4)
    }
    expect(stepped.size).toBe(2)
  })
})
