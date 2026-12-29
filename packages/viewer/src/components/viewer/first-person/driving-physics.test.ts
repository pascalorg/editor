import { beforeEach, describe, expect, test } from 'bun:test'
import {
  type ArrivalWaypoint,
  buildArrivalWaypoints,
  type CarPose,
  carPoint,
  computeChaseCamera,
  computeCockpitCamera,
  createDrivingState,
  type DrivingInput,
  type DrivingState,
  forwardOf,
  IDLE_DRIVING_HUD,
  MAX_SPEED,
  MAX_STEER,
  type Point,
  parseArrivalWaypoints,
  SEAT_LEFT,
  SEATED_EYE_HEIGHT,
  STANDING_EYE_HEIGHT,
  sampleCatmullRomArrival,
  sampleEnterCarPose,
  sampleExitCarPose,
  stepDrivingPhysics,
  useDrivingHudStore,
  WHEELBASE,
  wrapAngle,
  yawToward,
} from './driving-physics'

const coast: DrivingInput = { throttle: 0, brake: 0, steer: 0 }
const origin: CarPose = { position: [0, 0, 0], yaw: 0 }

function drive(state: DrivingState, input: Partial<DrivingInput>, seconds: number, fps = 60) {
  let next = state
  for (let i = 0; i < Math.round(seconds * fps); i++) {
    next = stepDrivingPhysics(next, { ...coast, ...input }, 1 / fps)
  }
  return next
}

describe('car dynamics', () => {
  test('torque is instant, boost is stronger and both respect their top speed', () => {
    const start = createDrivingState(origin)
    const normal = drive(start, { throttle: 1 }, 1)
    const boosted = drive(start, { throttle: 1, boost: true }, 1)
    expect(normal.speed).toBeGreaterThan(8.5)
    expect(boosted.speed).toBeGreaterThan(normal.speed + 4)
    expect(drive(start, { throttle: 1 }, 20).speed).toBeLessThanOrEqual(MAX_SPEED)
    // Yaw 0 drives along -Z.
    expect(normal.position[2]).toBeLessThan(-4)
    expect(normal.position[0]).toBeCloseTo(0)
    expect(normal.gear).toBe('D')
  })

  test('lifting off regenerates to a stop and never rolls backwards', () => {
    const rolling = drive(createDrivingState(origin), { throttle: 1 }, 1)
    const lifted = drive(rolling, {}, 1)
    expect(lifted.speed).toBeLessThan(rolling.speed - 2.5)
    expect(drive(rolling, {}, 8).speed).toBe(0)
    expect(drive(rolling, { handbrake: true }, 2)).toMatchObject({ speed: 0, gear: 'P' })
  })

  test('S brakes to a stop, then reverses, and W brakes the reverse', () => {
    const rolling = drive(createDrivingState(origin), { throttle: 1 }, 1)
    const reversing = drive(rolling, { brake: 1 }, 3)
    expect(reversing.gear).toBe('R')
    expect(reversing.speed).toBeLessThan(-3)
    expect(drive(rolling, { brake: 1 }, 20).speed).toBeGreaterThan(-5.6)
    expect(drive(reversing, { throttle: 1 }, 1).speed).toBeGreaterThan(0)
  })

  test('steering left turns left and the driven circle matches the wheelbase', () => {
    let state = drive(createDrivingState(origin), { throttle: 0.2, steer: 1 }, 1.2)
    expect(state.yaw).toBeGreaterThan(0)
    expect(state.position[0]).toBeLessThan(0)
    state = { ...state, speed: 3, steerAngle: 0.4 }
    const turned = stepDrivingPhysics(state, { ...coast, steer: 1 }, 1 / 60)
    const radius = turned.speed / turned.yawRate
    expect(radius).toBeCloseTo(WHEELBASE / Math.tan(turned.steerAngle), 0)
    const reversed = drive(createDrivingState(origin), { brake: 1, steer: 1 }, 1.5)
    expect(reversed.yaw).toBeLessThan(0)
  })

  test('lock shrinks with speed and lateral grip stays bounded', () => {
    const fast = drive(createDrivingState(origin), { throttle: 1 }, 6)
    const turning = drive(fast, { throttle: 1, steer: 1 }, 1.5)
    expect(turning.steerAngle).toBeLessThan(0.08)
    expect(turning.speed * turning.yawRate).toBeLessThan(8)
    const slow = drive(createDrivingState(origin), { steer: 1 }, 2)
    expect(slow.steerAngle).toBeCloseTo(MAX_STEER, 2)
  })

  test('the nose lifts under throttle and dips under braking; the body leans out of a bend', () => {
    const squat = drive(createDrivingState(origin), { throttle: 1 }, 0.4)
    expect(squat.pitch).toBeGreaterThan(0.01)
    const cruising = drive(squat, { throttle: 1 }, 1)
    expect(drive(cruising, { brake: 1 }, 0.3).pitch).toBeLessThan(-0.01)
    const left = drive(cruising, { throttle: 0.3, steer: 1 }, 0.8)
    expect(left.roll).toBeLessThan(-0.01)
    const rested = drive(left, { handbrake: true }, 5)
    expect(Math.abs(rested.pitch) + Math.abs(rested.roll)).toBeLessThan(1e-4)
  })

  test('settles on a banked road, and still leans out of its bends there', () => {
    const banked = { groundRoll: 0.16 }
    const straight = drive(createDrivingState(origin), { throttle: 1, ...banked }, 1.5)
    expect(straight.roll).toBeCloseTo(0.16, 3)
    // No knock on the way: the road's tilt comes in without exciting the springs.
    expect(straight.rollRate).toBeCloseTo(0, 9)
    const flat = drive(createDrivingState(origin), { throttle: 1 }, 1.5)
    const bend = { throttle: 0.3, steer: 1 }
    const leaning = drive(straight, { ...bend, ...banked }, 0.8)
    expect(leaning.roll - leaning.bank).toBeCloseTo(drive(flat, bend, 0.8).roll, 9)
    expect(leaning.roll).toBeLessThan(leaning.bank - 0.01)
    // The driver tilts with the road, but only half with the body on its springs.
    expect(computeCockpitCamera(straight).roll).toBeCloseTo(0.16, 3)
    // Where the ground is not sampled, as at rest, the car keeps its tilt.
    expect(drive(straight, { handbrake: true }, 4).roll).toBeCloseTo(straight.bank, 6)
  })

  test('the result does not depend on the frame rate and a stalled frame cannot teleport', () => {
    const input = { throttle: 1, steer: 0.5 }
    const at60 = drive(createDrivingState(origin), input, 2, 60)
    const at30 = drive(createDrivingState(origin), input, 2, 30)
    for (const axis of [0, 1, 2]) expect(at30.position[axis]).toBeCloseTo(at60.position[axis]!, 6)
    const moving = drive(createDrivingState(origin), { throttle: 1 }, 3)
    const stalled = stepDrivingPhysics(moving, coast, 5)
    expect(Math.hypot(stalled.position[2] - moving.position[2])).toBeLessThan(2.5)
    expect(stepDrivingPhysics(moving, coast, 0)).toEqual(moving)
  })

  test('is pure, follows the ground and stops short of an obstacle', () => {
    const state = createDrivingState(origin)
    const frozen = structuredClone(state)
    const climbed = drive(state, { throttle: 1, groundY: 2, slope: 0.1 }, 1)
    expect(state).toEqual(frozen)
    expect(climbed.position[1]).toBeCloseTo(2, 4)
    expect(climbed.slope).toBeCloseTo(0.1, 3)

    let car = createDrivingState(origin)
    for (let i = 0; i < 600; i++) {
      const clearAhead = 20 + car.position[2]
      car = stepDrivingPhysics(car, { ...coast, throttle: 1, clearAhead }, 1 / 60)
    }
    expect(car.position[2]).toBeGreaterThan(-20)
    expect(car.position[2]).toBeLessThan(-18)
  })
})

/** Barry and Goldman's pyramid: the textbook centripetal Catmull-Rom between `b` and `c`. */
function pyramid([a, b, c, d]: [Point, Point, Point, Point], u: number): Point {
  const knots = [0]
  for (const [p, q] of [
    [a, b],
    [b, c],
    [c, d],
  ] as const)
    knots.push(knots.at(-1)! + Math.sqrt(Math.hypot(q[0] - p[0], q[1] - p[1])))
  const [t0, t1, t2, t3] = knots as [number, number, number, number]
  const t = t1 + (t2 - t1) * u
  const mix = (p: Point, q: Point, from: number, to: number): Point => [
    (p[0] * (to - t) + q[0] * (t - from)) / (to - from),
    (p[1] * (to - t) + q[1] * (t - from)) / (to - from),
  ]
  const [a1, a2, a3] = [mix(a, b, t0, t1), mix(b, c, t1, t2), mix(c, d, t2, t3)]
  return mix(mix(a1, a2, t0, t2), mix(a2, a3, t1, t3), t1, t2)
}

describe('Catmull-Rom arrival spline', () => {
  // Long, short, long: what makes a uniform Catmull-Rom swing out and loop.
  const bend: Point[] = [
    [0, 60],
    [0, 30],
    [0, 4],
    [3, 0],
    [30, 0],
  ]
  const parked: CarPose = { position: [60, 1, 0], yaw: -Math.PI / 2 }
  const distance = (p: ArrivalWaypoint, [x, z]: Point) => Math.hypot(p.x - x, p.z - z)

  test('is the centripetal curve through its control points', () => {
    const route = sampleCatmullRomArrival(bend, parked, { ease: 0, step: 0.1 })
    for (const point of bend)
      expect(Math.min(...route.map((p) => distance(p, point)))).toBeLessThan(0.06)
    for (const i of [0, 1]) {
      const four = [bend[i]!, bend[i + 1]!, bend[i + 2]!, bend[i + 3]!] as const
      for (const u of [0.15, 0.5, 0.85]) {
        const oracle = pyramid([...four], u)
        expect(Math.min(...route.map((p) => distance(p, oracle)))).toBeLessThan(0.06)
      }
    }
  })

  test('takes a bend one way, without a loop, and hardly swings out of it', () => {
    const even = [60, 36, 20, 10].map((z): Point => [0, z])
    const round: Point[] = [...even, [3, 3], ...even.map(([, x]): Point => [x, 0]).reverse()]
    // Interpolating, the curve has to lean out a little: more where a short chord meets a long one.
    const cases = [
      { points: round, swing: 0.3 },
      { points: bend, swing: 1 },
    ]
    for (const { points, swing } of cases) {
      for (const ease of [0, 1.5]) {
        const route = sampleCatmullRomArrival(points, parked, { ease })
        const yaws = route.map((p) => p.yaw)
        expect(Math.min(...route.map((p) => Math.min(p.x, p.z)))).toBeGreaterThan(-swing)
        // A quarter turn to the right, plus what it leans out by before and after.
        expect(Math.max(...yaws)).toBeLessThan(0.07)
        expect(Math.min(...yaws)).toBeGreaterThan(-Math.PI / 2 - 0.07)
      }
    }
  })

  test('its samples are evenly spaced and its heading has no corner', () => {
    const turnOf = (step: number) => {
      const route = sampleCatmullRomArrival(bend, parked, { step })
      const [lengths, turns]: [number[], number[]] = [[], []]
      for (const [i, point] of route.slice(1).entries()) {
        lengths.push(point.distance - route[i]!.distance)
        turns.push(Math.abs(point.yaw - route[i]!.yaw))
      }
      for (const length of lengths) expect(length).toBeCloseTo(step, 1)
      return Math.max(...turns)
    }
    // A corner would turn the car as much however short the step.
    expect(turnOf(0.4)).toBeLessThan(0.12)
    expect(turnOf(0.1)).toBeLessThan(turnOf(0.4) / 3)
  })

  test('ends exactly on the parked pose and starts on the heading it is given', () => {
    const car: CarPose = { position: [60, 1, 0], yaw: -1.9 }
    const route = sampleCatmullRomArrival([...bend, [60.1, 0.1]], car, { startYaw: 0.3 })
    expect(route[0]).toMatchObject({ x: 0, z: 60, yaw: 0.3, distance: 0 })
    const last = route.at(-1)!
    expect([last.x, last.z, wrapAngle(last.yaw - car.yaw)]).toEqual([60, 0, expect.closeTo(0, 9)])
    expect(Math.abs(wrapAngle(route.at(-4)!.yaw - car.yaw))).toBeLessThan(0.1)
    expect(last.speed).toBe(0)
  })

  test('is fast on the straight, slow in the bend, and brakes no harder than it may', () => {
    const route = sampleCatmullRomArrival(bend, parked, { cruise: 14 })
    const at = (point: Point) =>
      route.reduce((best, p) => (distance(p, point) < distance(best, point) ? p : best))
    expect(at([0, 40]).speed).toBeGreaterThan(11)
    expect(at([1, 2]).speed).toBeLessThan(6)
    for (const [i, { speed, distance }] of route.slice(1).entries()) {
      const before = route[i]!
      expect(before.speed ** 2 - speed ** 2).toBeLessThan(3.9 * (distance - before.distance))
    }
  })

  test('repeated points, no point and the car itself as a point leave a route to follow', () => {
    for (const points of [
      [],
      [[60, 0]],
      [
        [0, 0],
        [0, 0],
        [30, 5],
        [30, 5.1],
      ],
    ] as Point[][]) {
      const route = sampleCatmullRomArrival(points, parked)
      expect(route.length).toBeGreaterThan(3)
      for (const point of route) expect(Object.values(point).every(Number.isFinite)).toBe(true)
      expect(route.at(-1)).toMatchObject({ x: 60, z: 0 })
    }
  })
})

describe('arrival from a car-arrival spawn', () => {
  const car: CarPose = { position: [40, 3, 12], yaw: 0.7 }
  const gate = { position: [-20, 3, 60] as [number, number, number], yaw: -0.4 }

  test('reads its waypoints, in either form and under either name, and drops what is no point', () => {
    const waypoints = [[1, 2], [3, 9, 4], [5], ['6', 7], [8, Number.NaN], null, [1, 2, 3, 4]]
    const points = [
      [1, 2],
      [3, 4],
    ]
    expect(parseArrivalWaypoints({ waypoints })).toEqual(points as never)
    expect(parseArrivalWaypoints({ arrivalWaypoints: waypoints })).toEqual(points as never)
    for (const metadata of [undefined, null, {}, { waypoints: 'x' }, { waypoints: {} }])
      expect(parseArrivalWaypoints(metadata)).toEqual([])
  })

  test('goes from the spawn, on its heading, through its waypoints, to the parked pose', () => {
    const waypoints: Point[] = [
      [-10, 30],
      [10, 18],
      [35, 20],
    ]
    const route = buildArrivalWaypoints({ ...car, arrival: { ...gate, waypoints } })
    expect(route[0]).toMatchObject({ x: -20, z: 60, yaw: -0.4 })
    for (const [x, z] of waypoints)
      expect(Math.min(...route.map((p) => Math.hypot(p.x - x, p.z - z)))).toBeLessThan(0.7)
    expect(route.at(-1)).toMatchObject({ x: 40, z: 12, speed: 0 })
    expect(wrapAngle(route.at(-1)!.yaw - car.yaw)).toBeCloseTo(0, 9)
  })
})

describe('cameras', () => {
  test('the driver sits front left and leans into the bend', () => {
    const state = { ...createDrivingState(origin), steerAngle: 0.5 }
    const eye = computeCockpitCamera(state)
    expect(eye.position[0]).toBeCloseTo(-0.4)
    expect(eye.position[1]).toBeCloseTo(0.98)
    expect(eye.position[2]).toBeCloseTo(-0.12)
    expect(eye.yaw).toBeGreaterThan(0)
  })

  test('the chase camera stays behind, looks at the car and trails its heading', () => {
    const state = createDrivingState({ position: [5, 1, 5], yaw: 1 })
    const settled = computeChaseCamera(state, null, 1 / 60)
    const [fx, fz] = forwardOf(1)
    const along = (settled.position[0] - 5) * fx + (settled.position[2] - 5) * fz
    expect(along).toBeLessThan(-6)
    expect(settled.pitch).toBeLessThan(0)
    expect(settled.yaw).toBeCloseTo(1)
    const trailing = computeChaseCamera({ ...state, yaw: 1.5 }, 1, 1 / 60)
    expect(trailing.trailYaw).toBeGreaterThan(1)
    expect(trailing.trailYaw).toBeLessThan(1.1)
  })
})

const parked: CarPose = { position: [1.4, 36, -20.2], yaw: -Math.PI / 2 }

describe('getting out and in', () => {
  /** The entrance of the house is across the car from its driver. */
  const door: [number, number, number] = [0, 36, -15.95]

  test('leaves from the seat, steps out past the open door, stands up and ends facing an entrance on that side', () => {
    const [x, y, z] = parked.position
    const near: [number, number, number] = [x + 3, y, z - 12]
    const start = sampleExitCarPose(0, parked, { lookAt: near })
    const seat = computeCockpitCamera(createDrivingState(parked))
    for (const i of [0, 1, 2]) expect(start.eyePos[i]!).toBeCloseTo(seat.position[i]!, 6)
    expect(start.yaw).toBeCloseTo(parked.yaw, 6)
    expect(sampleExitCarPose(0.22, parked).yaw).toBeGreaterThan(parked.yaw + 0.5)
    expect(sampleExitCarPose(0.22, parked).eyePos[2]).toBeCloseTo(seat.position[2], 6)

    const end = sampleExitCarPose(1, parked, { lookAt: near })
    // The nose points east, so the driver's left is north (-Z).
    expect(end.eyePos[2]).toBeCloseTo(seat.position[2] - 1.28, 6)
    expect(end.eyePos[0]).toBeCloseTo(seat.position[0] - 0.5, 6)
    expect(end.eyePos[1]).toBeCloseTo(36 + STANDING_EYE_HEIGHT, 6)
    expect(wrapAngle(end.yaw - yawToward(end.eyePos, near))).toBeCloseTo(0, 6)
    expect(end.pitch).toBeCloseTo(0, 6)
    expect(end).toMatchObject({ bodyMode: 'exiting-car', exitProgress: 1 })
    expect(sampleExitCarPose(4, parked, { lookAt: near })).toEqual(end)
  })

  test('turns away from the car when there is no entrance, or when it is behind the car', () => {
    const [x, , z] = sampleExitCarPose(1, parked).eyePos
    // East is ahead and north is to the left: the south is across the car.
    for (const lookAt of [null, door, [x, 36, z + 20], [x + 20, 36, z]] as const) {
      const { yaw } = sampleExitCarPose(1, parked, { lookAt: lookAt && [...lookAt] })
      const away = wrapAngle(yaw - parked.yaw)
      expect(away).toBeGreaterThan(0.2)
      expect(away).toBeLessThan(0.5)
    }
  })

  test('nobody stands where the door shuts', () => {
    // The hinge of the Roadster, metres to the left and ahead, and how far its door reaches from it.
    const [hinge, reach] = [[0.948, 0.808] as const, 1.32]
    const car = { position: [0, 0, 0] as [number, number, number], yaw: 0, seatAhead: -0.105 }
    for (let t = 0.72; t <= 1; t += 0.02) {
      const { eyePos } = sampleExitCarPose(t, car)
      const [left, ahead] = [-eyePos[0] - hinge[0], -eyePos[2] - hinge[1]]
      const angle = Math.atan2(left, -ahead)
      const open = 1.0123 * (1 - ((t - 0.72) / 0.28) ** 2 * (3 - (2 * (t - 0.72)) / 0.28))
      // Clear of its edge, or still on the inner side of the door as it swings.
      const clear = Math.hypot(left, ahead) - reach
      expect(clear > 0.2 || angle < open - 0.2).toBe(true)
    }
  })

  test('steps down onto lower ground with a footfall dip, without a jump in the eye path', () => {
    const lower = { lookAt: door, standGroundY: 35.7 }
    expect(sampleExitCarPose(1, parked, lower).eyePos[1]).toBeCloseTo(35.7 + STANDING_EYE_HEIGHT, 6)
    const plain = sampleExitCarPose(0.61, parked).eyePos[1]
    const s = Math.min(1, (0.61 - 0.3) / 0.42)
    expect(plain).toBeLessThan(36 + 0.98 + 0.68 * s * s * (3 - 2 * s) - 0.03)
    const frames = Math.round(1.85 * 60)
    for (let i = 1; i <= frames; i++) {
      const a = sampleExitCarPose((i - 1) / frames, parked, lower)
      const b = sampleExitCarPose(i / frames, parked, lower)
      expect(Math.hypot(...a.eyePos.map((v, k) => v - b.eyePos[k]!))).toBeLessThan(0.06)
      expect(Math.abs(b.yaw - a.yaw)).toBeLessThan(0.075)
    }
  })

  test('getting in starts at the visitor and ends in the seat looking ahead', () => {
    const from = { position: [2, 37.66, -23] as [number, number, number], yaw: 2.6, pitch: 0.1 }
    const start = sampleEnterCarPose(0, parked, from)
    expect(start.eyePos).toEqual(from.position)
    expect(start).toMatchObject({ yaw: 2.6, pitch: 0.1, exitProgress: 1 })
    const end = sampleEnterCarPose(1, parked, from)
    const seat = computeCockpitCamera(createDrivingState(parked))
    for (const i of [0, 1, 2]) expect(end.eyePos[i]!).toBeCloseTo(seat.position[i]!, 6)
    expect(wrapAngle(end.yaw - parked.yaw)).toBeCloseTo(0, 6)
    expect(end.exitProgress).toBe(0)
  })
})

describe('driving HUD store', () => {
  beforeEach(() => {
    useDrivingHudStore.setState({
      ...IDLE_DRIVING_HUD,
      parkedCar: null,
      requests: { exit: 0, camera: 0, arrival: 0 },
    })
  })

  test('counts presses and notifies only when the snapshot changes', () => {
    const store = useDrivingHudStore.getState()
    let updates = 0
    const stop = useDrivingHudStore.subscribe(() => updates++)
    store.setSnapshot({ speedKmh: 12, gear: 'D' })
    store.setSnapshot({ speedKmh: 12, gear: 'D' })
    expect(updates).toBe(1)
    stop()
    store.requestExitCar()
    store.requestToggleCamera()
    store.requestToggleAutoArrival()
    store.requestToggleAutoArrival()
    expect(useDrivingHudStore.getState().requests).toEqual({ exit: 1, camera: 1, arrival: 2 })
    const parked = {
      nodeId: 'item_a',
      position: [1, 2, 3] as [number, number, number],
      yaw: 1,
      groundY: 2,
    }
    store.setParkedCar(parked)
    expect(useDrivingHudStore.getState().parkedCar).toEqual(parked)
  })
})

test('the driver of a car with its own seat sits, gets out and gets in there', () => {
  const [position, yaw, seatAhead] = [[4, 1, -3] as [number, number, number], 0.7, -0.105]
  const state = createDrivingState({ position, yaw, seatAhead })
  const eye = carPoint(state, SEAT_LEFT, seatAhead, SEATED_EYE_HEIGHT)
  const [out, back] = [sampleExitCarPose(0, state), sampleEnterCarPose(1, state)]
  for (const at of [computeCockpitCamera(state).position, out.eyePos, back.eyePos])
    for (const axis of [0, 1, 2]) expect(at[axis]).toBeCloseTo(eye[axis]!, 5)
  expect(createDrivingState({ position, yaw })).not.toHaveProperty('seatAhead')
})
