import { create } from 'zustand'

/**
 * Car dynamics, arrival route, camera poses and HUD store of the driving mode. Everything but the
 * store is a pure function of its arguments.
 *
 * Yaw follows the walkthrough camera: Y-up, 0 looks along -Z, positive turns left. `steer`,
 * `steerAngle` and `yawRate` share that sign. `position` is the car's centre on the ground (world).
 */
export type Vec3 = [number, number, number]
export type DrivingCameraView = 'cockpit' | 'chase'
export type DrivingPhase = 'driving' | 'auto-arriving' | 'exiting' | 'entering'
export type CarPose = {
  position: Vec3
  yaw: number
  /** Metres from the middle of the car forward to its driver's eyes, if not `SEAT_AHEAD`. */
  seatAhead?: number
  /** The scene's own gates for this car, from its car-arrival spawn. */
  arrival?: ArrivalStart
}
/** Where an arrival starts (world), and the plan points [x, z] its path then goes through. */
export type ArrivalStart = { position: Vec3; yaw: number; waypoints: Point[] }

export const WHEELBASE = 2.825
/** Metres from the middle of the car out to the middle of a wheel. */
export const HALF_TRACK = 0.82
export const MAX_STEER = 0.6
export const MAX_SPEED = 22
export const BOOST_SPEED = 30
export const EXIT_DURATION = 1.85
export const ENTER_DURATION = 1.1
export const SEATED_EYE_HEIGHT = 0.98
/** The walkthrough's own eyes, with its capsule at rest on its spring: who gets out must not sink or rise. */
export const STANDING_EYE_HEIGHT = 1.592
export const NEAR_CAR_DISTANCE = 3.4
/** Driver's seat from the car centre: metres to the left and ahead. */
export const SEAT_LEFT = 0.4
export const SEAT_AHEAD = 0.12
/** From the seat to where the driver stands: a hand's breadth clear of the car's own collider. */
export const EXIT_SIDESTEP = 1.28
/** And back past the edge of the open door, which would shut through them otherwise. */
const STEP_BACK = 0.5
/** Radians to the left of the car's nose, the least the driver turns to: W then clears the car. */
const AWAY = 0.3
const WHEEL_RADIUS = 0.35
const MAX_STEP = 1 / 60

/**
 * `speed` is signed m/s, negative in reverse. A positive `pitch` lifts the nose, a negative `roll`
 * leans right, a positive `slope` climbs. `bank` is the part of `roll` that is the road's own tilt:
 * the rest is the body on its springs. `sequence` is the progress of the exit or enter animation.
 */
const AT_REST = { speed: 0, steerAngle: 0, yawRate: 0, wheelSpin: 0, pitch: 0, pitchRate: 0 }
const LEVEL = { roll: 0, rollRate: 0, bank: 0, slope: 0, arrivalDistance: 0, sequence: 0 }

export type DrivingState = CarPose &
  typeof AT_REST &
  typeof LEVEL & { phase: DrivingPhase; cameraView: DrivingCameraView; gear: 'P' | 'D' | 'R' }

/** `groundRoll` is positive where the road is higher on the car's right, as `roll` is. */
export type GroundSample = { groundY?: number; slope?: number; groundRoll?: number }
export type DrivingInput = GroundSample & {
  throttle: number
  /** Brakes while rolling forward, then reverses. */
  brake: number
  /** -1 (right) to 1 (left). */
  steer: number
  boost?: boolean
  handbrake?: boolean
  /** Free metres past the bumpers. */
  clearAhead?: number
  clearBehind?: number
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const ease = (value: number) => {
  const t = clamp(value, 0, 1)
  return t * t * (3 - 2 * t)
}
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const damp = (from: number, to: number, rate: number, dt: number) =>
  lerp(from, to, 1 - Math.exp(-rate * dt))
const toward = (from: number, to: number, step: number) =>
  from < to ? Math.min(to, from + step) : Math.max(to, from - step)
export const wrapAngle = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle))
export const forwardOf = (yaw: number): [number, number] => [-Math.sin(yaw), -Math.cos(yaw)]
export const yawToward = (from: readonly number[], to: readonly number[]) =>
  Math.atan2(from[0]! - to[0]!, from[2]! - to[2]!)

/** A point `ahead` and `left` metres from the car's centre, `up` metres over its ground. */
export function carPoint({ position, yaw }: CarPose, left: number, ahead: number, up: number) {
  const [fx, fz] = forwardOf(yaw)
  return [
    position[0] + fx * ahead + fz * left,
    position[1] + up,
    position[2] + fz * ahead - fx * left,
  ] as Vec3
}

export function createDrivingState(pose: CarPose, phase: DrivingPhase = 'driving'): DrivingState {
  const position: Vec3 = [...pose.position]
  const { yaw, seatAhead = SEAT_AHEAD } = pose
  const rest = { ...AT_REST, ...LEVEL, phase, cameraView: 'cockpit', gear: 'P' } as const
  return { ...rest, position, yaw, ...(seatAhead !== SEAT_AHEAD && { seatAhead }) }
}

/** Ground following, wheel spin and the damped springs behind squat, dive and body roll. */
function settleChassis(state: DrivingState, accel: number, ground: GroundSample, dt: number) {
  const pitchTarget = clamp(accel * 0.0034, -0.045, 0.045)
  const rollTarget = clamp(-state.speed * state.yawRate * 0.0055, -0.05, 0.05)
  state.pitchRate += ((pitchTarget - state.pitch) * 81 - state.pitchRate * 10) * dt
  state.pitch += state.pitchRate * dt
  const lean = state.roll - state.bank
  state.rollRate += ((rollTarget - lean) * 64 - state.rollRate * 9) * dt
  state.bank = damp(state.bank, ground.groundRoll ?? state.bank, 9, dt)
  state.roll = state.bank + lean + state.rollRate * dt
  state.wheelSpin += (state.speed / WHEEL_RADIUS) * dt
  state.position[1] = damp(state.position[1], ground.groundY ?? state.position[1], 14, dt)
  state.slope = damp(state.slope, ground.slope ?? state.slope, 9, dt)
}

function longitudinalAccel(state: DrivingState, input: DrivingInput) {
  const { speed } = state
  if (input.handbrake) return { accel: 15, brakes: true }
  if (input.throttle > 0) {
    if (speed < -0.05) return { accel: 11, brakes: true }
    const top = input.boost ? BOOST_SPEED : MAX_SPEED
    if (speed > top) return { accel: 3, brakes: true }
    const torque = (input.boost ? 14.5 : 9.5) * (1 - (Math.max(0, speed) / top) ** 3)
    return { accel: torque * input.throttle, brakes: false }
  }
  if (input.brake > 0) {
    if (speed > 0.05) return { accel: 11 * input.brake, brakes: true }
    const push = 4 * input.brake * (1 - (Math.max(0, -speed) / 5.5) ** 2)
    return { accel: -Math.max(0, push), brakes: false }
  }
  return { accel: 3.2, brakes: true }
}

function driveSubstep(state: DrivingState, input: DrivingInput, dt: number) {
  const before = state.speed
  const { accel, brakes } = longitudinalAccel(state, input)
  // Braking and regeneration stop the car; only the pedals carry it through zero.
  state.speed = brakes ? toward(before, 0, accel * dt) : before + accel * dt
  const free = state.speed > 0 ? input.clearAhead : input.clearBehind
  if (free !== undefined) {
    const limit = Math.sqrt(2 * 11 * Math.max(0, free - 0.3))
    state.speed = clamp(state.speed, -limit, limit)
  }
  if (state.speed > 0.05) state.gear = 'D'
  else if (state.speed < -0.05) state.gear = 'R'
  else if (input.handbrake) state.gear = 'P'

  // Front lock shrinks with speed so full key steering stays within the tyres' lateral grip.
  const grip = Math.atan((7.5 * WHEELBASE) / Math.max(1, state.speed ** 2))
  const target = clamp(input.steer, -1, 1) * Math.min(MAX_STEER, grip)
  state.steerAngle = damp(state.steerAngle, target, input.steer ? 5 : 7.5, dt)

  // Bicycle model: the rear axle rolls along the heading and the centre rides ahead of it.
  const travel = ((before + state.speed) / 2) * dt
  const turn = (travel / WHEELBASE) * Math.tan(state.steerAngle)
  const rear = carPoint(state, 0, -WHEELBASE / 2, 0)
  const [fx, fz] = forwardOf(state.yaw + turn / 2)
  state.yaw += turn
  state.yawRate = turn / dt
  const position: Vec3 = [rear[0] + fx * travel, rear[1], rear[2] + fz * travel]
  state.position = carPoint({ position, yaw: state.yaw }, 0, WHEELBASE / 2, 0)
  settleChassis(state, (state.speed - before) / dt, input, dt)
}

type Substep = (next: DrivingState, dt: number) => void

function substeps(state: DrivingState, delta: number, step: Substep) {
  const next: DrivingState = { ...state, position: [...state.position] }
  // A long frame must not teleport the car, and the result must not depend on the frame rate.
  const total = clamp(delta, 0, 0.1)
  const count = Math.ceil(total / MAX_STEP - 1e-6)
  for (let i = 0; i < count; i++) step(next, total / count)
  return next
}

export function stepDrivingPhysics(state: DrivingState, input: DrivingInput, delta: number) {
  return substeps(state, delta, (next, dt) => driveSubstep(next, input, dt))
}

/** World plan position and heading (continuous, never wrapped) at a `distance` along the route. */
type RouteKey = 'x' | 'z' | 'yaw' | 'curvature' | 'distance' | 'speed'
export type ArrivalWaypoint = Record<RouteKey, number>
export type Point = readonly [number, number]
const gap = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1])

/** Stark villa: from 26 m outside the "10880 Malibu Point" gates along the drive to the court. */
const STARK_CAR: Point = [1.4, -20.2]
const pairs = (flat: number[]) =>
  flat.flatMap((x, i): Point[] => (i % 2 ? [] : [[x, flat[i + 1]!]]))
const STARK_DRIVE = pairs([
  96.85, -31.35, 84, -28.8, 71.35, -26.25, 56, -23.5, 45, -22.5, 32.5, -21.9, 20, -21.9,
])
/** Past the canopy, around the agave island, then in between the canopy piers from the north. */
const STARK_LOOP = [
  ...pairs([8, -22.3, -5.77, -23.11, -10.42, -20.9, -18.39, -16.98]),
  ...[16, 56, 96, 136, 176].map((degrees): Point => {
    const angle = (-degrees * Math.PI) / 180
    return [-19.5 + 4.71 * Math.sin(angle), -21.5 + 4.71 * Math.cos(angle)]
  }),
  ...pairs([-16.03, -25.09, -12.44, -23.12, -4.96, -22.51, -3.3, -21.5, -2.18, -20.62]),
]
const STARK_DIRECT = pairs([10.4, -22.6, 6.4, -21.7])

/** Control points nearer than this are one: a knot interval of zero has no tangent. */
const SAME_POINT = 0.5
/** Metres before the stop, and m/s there at most: it rolls through a gate or a tunnel. */
const [HOME_STRETCH, HOME_SPEED] = [20, 5.8]

/**
 * The waypoints a car-arrival spawn carries in its metadata, as plan points. An entry is [x, z] or
 * [x, y, z]; the ground gives the height, and what is no point is left out.
 */
export function parseArrivalWaypoints(metadata: unknown): Point[] {
  const { waypoints, arrivalWaypoints } = (metadata ?? {}) as Record<string, unknown>
  const list = Array.isArray(waypoints) ? waypoints : arrivalWaypoints
  if (!Array.isArray(list)) return []
  return list.flatMap((entry): Point[] => {
    const sized = Array.isArray(entry) && (entry.length === 2 || entry.length === 3)
    return sized && entry.every(Number.isFinite) ? [[entry[0], entry.at(-1)]] : []
  })
}

export type ArrivalSplineOptions = {
  /** Heading at the first point. Without it, the path sets off toward the second. */
  startYaw?: number
  /** Metres between two samples. The car is interpolated linearly between them. */
  step?: number
  /** Metres over which a change of curvature is spread. 0 is the bare spline. */
  ease?: number
  /** Top speed in m/s. By default a long road is taken faster than a driveway. */
  cruise?: number
}

/** The centripetal Catmull-Rom curve through `points`, clamped to a heading at its ends. */
function catmullRom(points: Point[], start: Point | null, end: Point): Point[] {
  const chords = points.slice(1).map((point, i) => gap(point, points[i]!))
  // Knots at the square root of the chord (alpha 0.5): no overshoot, cusp or loop in a tight bend.
  const knots = chords.map(Math.sqrt)
  const slope = (i: number, axis: 0 | 1) => (points[i + 1]![axis] - points[i]![axis]) / knots[i]!
  const tangent = (i: number, axis: 0 | 1) => {
    if (i === points.length - 1) return end[axis] * knots[i - 1]!
    if (i === 0) return start ? start[axis] * knots[0]! : slope(0, axis)
    const [a, b] = [knots[i - 1]!, knots[i]!]
    return (slope(i - 1, axis) * b + slope(i, axis) * a) / (a + b)
  }
  const curve: Point[] = [points[0]!]
  for (const [i, chord] of chords.entries()) {
    const at = (axis: 0 | 1, t: number) => {
      const [p0, p1] = [points[i]![axis], points[i + 1]![axis]]
      const [m0, m1] = [tangent(i, axis) * knots[i]!, tangent(i + 1, axis) * knots[i]!]
      return p0 + t * (m0 + t * (3 * (p1 - p0) - 2 * m0 - m1 + t * (2 * (p0 - p1) + m0 + m1)))
    }
    const count = Math.ceil(chord / 0.1)
    for (let k = 1; k <= count; k++) curve.push([at(0, k / count), at(1, k / count)])
    curve[curve.length - 1] = points[i + 1]!
  }
  return curve
}

/** The same line, as points an equal length apart. Both ends stay. */
function atEqualSteps(line: Point[], step: number): Point[] {
  const lengths = [0]
  for (let i = 1; i < line.length; i++) lengths.push(lengths[i - 1]! + gap(line[i]!, line[i - 1]!))
  const total = lengths.at(-1)!
  const count = Math.max(4, Math.round(total / step))
  let i = 1
  return Array.from({ length: count + 1 }, (_, k): Point => {
    if (k === count) return line.at(-1)!
    const length = (total * k) / count
    while (i < line.length - 1 && lengths[i]! < length) i++
    const [a, b] = [line[i - 1]!, line[i]!]
    const t = clamp((length - lengths[i - 1]!) / (lengths[i]! - lengths[i - 1]!), 0, 1)
    return [lerp(a[0], b[0], t), lerp(a[1], b[1], t)]
  })
}

/**
 * The drive along a centripetal Catmull-Rom spline through the control points, ending exactly on
 * `endPose`: evenly spaced samples with their heading, curvature and speed.
 */
export function sampleCatmullRomArrival(
  controlPoints: readonly Point[],
  endPose: CarPose,
  { startYaw, step = 0.4, ease = 1.5, cruise }: ArrivalSplineOptions = {},
): ArrivalWaypoint[] {
  const parked: Point = [endPose.position[0], endPose.position[2]]
  const end = forwardOf(endPose.yaw)
  const points: Point[] = []
  for (const point of controlPoints) {
    if (gap(point, points.at(-1) ?? [1e9, 1e9]) > SAME_POINT) points.push(point)
  }
  while (points.length && gap(points.at(-1)!, parked) <= SAME_POINT) points.pop()
  if (!points.length) points.push([parked[0] - end[0], parked[1] - end[1]])
  points.push(parked)

  const start = startYaw === undefined ? null : forwardOf(startYaw)
  let path = atEqualSteps(catmullRom(points, start, end), step)
  // A Catmull-Rom's curvature jumps at its knots, which twitches the wheel and the camera. Spread
  // it, over less and less toward the ends: they keep their place and their heading.
  for (let pass = Math.round(2 * (ease / step) ** 2); pass > 0; pass--) {
    path = path.map((p, i, all) => {
      const edge = Math.min(i, all.length - 1 - i)
      if (pass > 2 * (edge / 3) ** 2) return p
      const [a, b] = [all[i - 1]!, all[i + 1]!]
      return [(a[0] + 2 * p[0] + b[0]) / 4, (a[1] + 2 * p[1] + b[1]) / 4]
    })
  }
  const route: ArrivalWaypoint[] = []
  for (const [i, [x, z]] of path.entries()) {
    const last = route.at(-1)
    const [a, b] = [path[i - 1] ?? path[i]!, path[i + 1] ?? path[i]!]
    const [dx, dz] = i === path.length - 1 ? end : i || !start ? [b[0] - a[0], b[1] - a[1]] : start
    const heading = Math.atan2(-dx, -dz)
    const yaw = last ? last.yaw + wrapAngle(heading - last.yaw) : heading
    const length = last ? Math.hypot(x - last.x, z - last.z) : 0
    const curvature = last ? (yaw - last.yaw) / length : 0
    route.push({ x, z, yaw, curvature, distance: (last?.distance ?? 0) + length, speed: 0 })
  }
  // Slow for the bends, brake ahead of them, and let the last metres fade to a jerk-free stop.
  const total = route.at(-1)!.distance
  const top = cruise ?? clamp(total / 18, 10.5, 15)
  for (let i = route.length - 1; i >= 0; i--) {
    const point = route[i]!
    const left = total - point.distance
    const next = route[i + 1] ?? point
    const bend = Math.sqrt(2.4 / Math.max(1e-4, Math.abs(point.curvature)))
    const braking = Math.sqrt(next.speed ** 2 + 3.8 * (next.distance - point.distance))
    const cap = left < HOME_STRETCH ? Math.min(top, HOME_SPEED) : top
    point.speed = Math.min(cap, bend, braking, 1.15 * left ** (2 / 3))
  }
  return route
}

/**
 * Burj Al Arab: from the mainland abutment along the centreline of the causeway, a half cosine that
 * swings 35 m over its 182, then counterclockwise round the court's 7 m carriageway to the portal.
 */
const BURJ_COURT: Point = [0, 48]
const causeway = (z: number): Point => [17.5 * (1 - Math.cos((Math.PI * (z - 85)) / 182)), z]
const BURJ_DRIVE = Array.from({ length: 18 }, (_, i) => causeway(258 - 10 * i))
const BURJ_LOOP = pairs([
  0, 78, 0.77, 68.81, 3.26, 63.73, 9.85, 57.57, 12.86, 53.84, 14.46, 49.01, 13.63, 43.04, 10.12,
  36.95, 5.74, 33.9,
])

/** What is left of a route for a car that starts at `from`: nothing it already has beside it. */
function onwardFrom(from: ArrivalStart, points: Point[]): Point[] {
  const start: Point = [from.position[0], from.position[2]]
  const [fx, fz] = forwardOf(from.yaw)
  const reach = points.map((point) => gap(point, start))
  const nearest = reach.indexOf(Math.min(...reach))
  const [x, z] = points[nearest]!
  const ahead = (x - start[0]) * fx + (z - start[1]) * fz > 4
  return points.slice(ahead ? nearest : nearest + 1)
}

/**
 * The route that ends exactly on the parked pose. It starts at the scene's car-arrival spawn if it
 * has one and goes through that spawn's waypoints; without them it takes the drive known for the
 * place, or pulls in from behind. With `from`, joins it from a car already on the way; a car
 * elsewhere gets the whole route, so the arrival cuts back to its start.
 */
export function buildArrivalWaypoints(car: CarPose, from?: CarPose): ArrivalWaypoint[] {
  const [x, y, z] = car.position
  const { arrival } = car
  const back = (metres: number, side = 0): Point => {
    const [px, , pz] = carPoint(car, side, -metres, 0)
    return [px, pz]
  }
  const nose = forwardOf(car.yaw)[0]
  const stark = gap([x, z], STARK_CAR) < 2.5 && Math.abs(y - 36) < 2 && Math.abs(nose) > 0.94
  const burj = gap([x, z], BURJ_COURT) < 22 && Math.abs(y) < 6
  const known = stark
    ? [...STARK_DRIVE, ...(nose > 0 ? STARK_LOOP : STARK_DIRECT)]
    : burj
      ? [...BURJ_DRIVE, ...BURJ_LOOP]
      : null
  let points = known ?? [back(26, 3.2), back(18, 2.6), back(9, 0.7)]
  if (arrival) {
    const start: Point = [arrival.position[0], arrival.position[2]]
    const near = (point: Point) => gap(point, back(0)) + 6 < gap(start, back(0))
    const onward = known ? onwardFrom(arrival, known) : points.filter(near)
    points = [start, ...(arrival.waypoints.length ? arrival.waypoints : onward)]
  }
  const route = sampleCatmullRomArrival(points, car, { startYaw: arrival?.yaw })
  if (!from) return route

  const start: Point = [from.position[0], from.position[2]]
  const reach = (point: ArrivalWaypoint) => gap([point.x, point.z], start)
  const near = route
    .filter((point) => Math.abs(wrapAngle(point.yaw - from.yaw)) < 1)
    .reduce<ArrivalWaypoint | null>((best, p) => (!best || reach(p) < reach(best) ? p : best), null)
  const last = route.at(-1)!.distance
  if (!near || reach(near) > 7 || last - near.distance < 12) return route
  const rest = route.filter(
    ({ distance }, i) => distance > near.distance + 9 && distance < last - 1.5 && i % 8 === 0,
  )
  const merge = [start, ...rest.map((point): Point => [point.x, point.z])]
  return sampleCatmullRomArrival(merge, car, { startYaw: from.yaw })
}

export function sampleArrival(route: ArrivalWaypoint[], distance: number): ArrivalWaypoint {
  const after = route.findIndex((point) => point.distance > distance)
  const at = after < 0 ? route.length - 1 : Math.max(1, after)
  const [a, b] = [route[at - 1]!, route[at]!]
  const t = clamp((distance - a.distance) / Math.max(1e-6, b.distance - a.distance), 0, 1)
  const mix = (key: keyof ArrivalWaypoint) => lerp(a[key], b[key], t)
  const [x, z, yaw] = [mix('x'), mix('z'), mix('yaw')]
  return { x, z, yaw, curvature: mix('curvature'), distance, speed: mix('speed') }
}

/** Glides along the route; on arrival the car is in park and the phase is back to 'driving'. */
export function stepAutoArrival(
  state: DrivingState,
  route: ArrivalWaypoint[],
  delta: number,
  ground: GroundSample = {},
): DrivingState {
  const total = route.at(-1)!.distance
  return substeps(state, delta, (next, dt) => {
    if (next.phase !== 'auto-arriving') return settleChassis(next, 0, ground, dt)
    const before = next.speed
    const left = total - next.arrivalDistance
    const cruise = sampleArrival(route, next.arrivalDistance).speed
    // Exact fade law near the stop: the linear blend of samples would hold a crawl there.
    const target = left < 2 ? Math.min(cruise + 0.05, 1.15 * left ** (2 / 3)) : cruise
    const speed = toward(before, target, (before > target ? 4 : 2.8) * dt)
    next.speed = Math.max(Math.min(0.03, left / dt), speed)
    next.arrivalDistance = Math.min(total, next.arrivalDistance + next.speed * dt)
    const point = sampleArrival(route, next.arrivalDistance)
    next.position = [point.x, next.position[1], point.z]
    Object.assign(next, { gear: 'D', yaw: point.yaw, yawRate: point.curvature * next.speed })
    next.steerAngle = damp(next.steerAngle, Math.atan(WHEELBASE * point.curvature), 9, dt)
    if (total - next.arrivalDistance < 0.004) {
      Object.assign(next, { phase: 'driving', gear: 'P', speed: 0, yawRate: 0 })
    }
    settleChassis(next, (next.speed - before) / dt, ground, dt)
  })
}

type Glance = { yaw: number; pitch: number }
const AHEAD: Glance = { yaw: 0, pitch: 0 }
export type CameraPose = { position: Vec3; yaw: number; pitch: number; roll: number }

/** Driver's eyes: they tilt with the road, lean into the bend and take part of the suspension. */
export function computeCockpitCamera(state: DrivingState, glance = AHEAD): CameraPose {
  return {
    position: carPoint(state, SEAT_LEFT, state.seatAhead ?? SEAT_AHEAD, SEATED_EYE_HEIGHT),
    yaw: state.yaw + glance.yaw + state.steerAngle * 0.16,
    pitch: state.slope + state.pitch * 0.6 + glance.pitch,
    roll: (state.bank + state.roll) / 2,
  }
}

/** Trails the car's heading with a lag. Feed the returned `trailYaw` back on the next frame. */
export function computeChaseCamera(
  state: DrivingState,
  trailYaw: number | null,
  dt: number,
  glance = AHEAD,
): CameraPose & { trailYaw: number } {
  const behind = trailYaw ?? state.yaw
  const trail = behind + wrapAngle(state.yaw - behind) * (1 - Math.exp(-4.2 * dt))
  const view = { position: state.position, yaw: trail + glance.yaw }
  const position = carPoint(view, 0, -(6.3 + Math.abs(state.speed) * 0.07), 2.35 - glance.pitch * 2)
  const target = carPoint(state, 0, 1.2, 0.95)
  const flat = Math.hypot(target[0] - position[0], target[2] - position[2])
  const pitch = Math.atan2(target[1] - position[1], flat)
  return { position, yaw: yawToward(position, target), pitch, roll: 0, trailYaw: trail }
}

type SequenceProgress = { bodyMode: 'exiting-car'; exitProgress: number }
export type CarSequencePose = SequenceProgress & { eyePos: Vec3; yaw: number; pitch: number }
/** What the driver turns to once standing (world), the ground there if not the car's, and the side. */
export type ExitCarOptions = { lookAt?: Vec3 | null; standGroundY?: number; side?: 1 | -1 }

/** Where the driver stands once the door is shut again. */
export const besideCar = (car: CarPose, up = 0, side = 1, out = SEAT_LEFT + EXIT_SIDESTEP) =>
  carPoint(car, side * out, (car.seatAhead ?? SEAT_AHEAD) - STEP_BACK, up)

/** Settle and glance at the door, slide out over the sill while rising, turn to the entrance. */
export function sampleExitCarPose(
  t: number,
  car: CarPose,
  { lookAt, standGroundY, side = 1 }: ExitCarOptions = {},
): CarSequencePose {
  const progress = clamp(t, 0, 1)
  const out = ease((progress - 0.22) / 0.5)
  const rise = ease((progress - 0.3) / 0.42)
  const bump = (from: number, to: number) =>
    Math.sin(Math.PI * clamp((progress - from) / (to - from), 0, 1)) ** 2
  const ahead = car.seatAhead ?? SEAT_AHEAD
  const back = STEP_BACK * ease((progress - 0.5) / 0.32)
  const left = lerp(SEAT_LEFT, side * (SEAT_LEFT + EXIT_SIDESTEP), out)
  const eyePos = carPoint(car, left, ahead - back, 0)
  const floor = lerp(car.position[1], standGroundY ?? car.position[1], out)
  const dip = 0.012 * bump(0, 0.22) + 0.045 * bump(0.52, 0.7)
  eyePos[1] = floor + lerp(SEATED_EYE_HEIGHT, STANDING_EYE_HEIGHT, rise) - dip
  const door = 0.62 * ease(progress / 0.22) + 0.2 * out
  // The entrance may be behind the car, and its first step would be into the door.
  const entrance = lookAt && side * wrapAngle(yawToward(besideCar(car, 0, side), lookAt) - car.yaw)
  const clear = typeof entrance === 'number' && entrance > AWAY && entrance < Math.PI - AWAY
  const turn = (clear ? entrance : AWAY) - 0.82
  return {
    eyePos,
    yaw: car.yaw + side * (door + turn * ease((progress - 0.42) / 0.58)),
    pitch: -0.3 * bump(0.12, 0.8),
    bodyMode: 'exiting-car',
    exitProgress: progress,
  }
}

/** From wherever the visitor stands to the open door, then down into the seat. */
export function sampleEnterCarPose(
  t: number,
  car: CarPose,
  from?: Omit<CameraPose, 'roll'>,
): CarSequencePose {
  const progress = clamp(t, 0, 1)
  const reach = ease(progress / 0.55)
  const seat = ease((progress - 0.35) / 0.65)
  const ahead = car.seatAhead ?? SEAT_AHEAD
  const door = carPoint(car, SEAT_LEFT + EXIT_SIDESTEP, ahead, STANDING_EYE_HEIGHT)
  const start = from ?? { position: door, yaw: car.yaw + 0.62, pitch: 0 }
  const eye = carPoint(car, SEAT_LEFT, ahead, SEATED_EYE_HEIGHT)
  const mix = (i: 0 | 1 | 2) => lerp(lerp(start.position[i], door[i], reach), eye[i], seat)
  return {
    eyePos: [mix(0), mix(1), mix(2)],
    yaw: start.yaw + wrapAngle(car.yaw - start.yaw) * ease(progress),
    pitch: start.pitch * (1 - reach) - 0.28 * Math.sin(Math.PI * progress) ** 2,
    bodyMode: 'exiting-car',
    exitProgress: 1 - progress,
  }
}

export type DrivingHudSnapshot = {
  active: boolean
  phase: DrivingPhase
  cameraView: DrivingCameraView
  speedKmh: number
  gear: 'P' | 'D' | 'R'
  steerAngle: number
  autoArriving: boolean
  canExit: boolean
  /** The walkthrough's visitor stands within `NEAR_CAR_DISTANCE` of the parked car. */
  nearCar: boolean
  carName: string
  headlightsOn: boolean
  wiperEnabled: boolean
}
/** `yaw` is the heading of the car's nose, in the camera convention above. */
export type ParkedCar = { nodeId: string | null; position: Vec3; yaw: number; groundY: number }

export type DrivingRequest = 'exit' | 'camera' | 'arrival' | 'lights' | 'wipers'
export type DrivingHudState = DrivingHudSnapshot & {
  /** Set: the controller starts by getting into the car there. Null: it starts at the gates. */
  parkedCar: ParkedCar | null
  /** Press counters, consumed by the mounted controller. */
  requests: Record<DrivingRequest, number>
  setSnapshot: (snapshot: Partial<DrivingHudSnapshot>) => void
  setParkedCar: (car: ParkedCar | null) => void
  requestExitCar: () => void
  requestToggleCamera: () => void
  requestToggleAutoArrival: () => void
  requestToggleHeadlights: () => void
  requestToggleWipers: () => void
}

const PARKED = { active: false, phase: 'driving', cameraView: 'cockpit', gear: 'P' } as const
const QUIET = { speedKmh: 0, steerAngle: 0, autoArriving: false, canExit: false, nearCar: false }
const REST = { carName: '', headlightsOn: false, wiperEnabled: false }
export const IDLE_DRIVING_HUD: DrivingHudSnapshot = { ...PARKED, ...QUIET, ...REST }

export const useDrivingHudStore = create<DrivingHudState>((set) => {
  const press = (key: keyof DrivingHudState['requests']) => () =>
    set(({ requests }) => ({ requests: { ...requests, [key]: requests[key] + 1 } }))
  return {
    ...IDLE_DRIVING_HUD,
    parkedCar: null,
    requests: { exit: 0, camera: 0, arrival: 0, lights: 0, wipers: 0 },
    setSnapshot: (snapshot) =>
      set((state) => {
        const keys = Object.keys(snapshot) as (keyof DrivingHudSnapshot)[]
        return keys.every((key) => state[key] === snapshot[key]) ? state : snapshot
      }),
    setParkedCar: (parkedCar) => set({ parkedCar }),
    requestExitCar: press('exit'),
    requestToggleCamera: press('camera'),
    requestToggleAutoArrival: press('arrival'),
    requestToggleHeadlights: press('lights'),
    requestToggleWipers: press('wipers'),
  }
})
