import { Vector3 } from 'three'
import type { createProbe } from './drive-probe'
import * as Drive from './driving-physics'

type Probe = Pick<ReturnType<typeof createProbe>, 'cast'>
type Point = Drive.Vec3

/** Metres between two looks at the floor of the route, and between two places of the nose. */
const [FLOOR_STEP, NOSE_STEP] = [0.2, 0.5]
/** Metres a wheel goes up or down at once, a kerb, and for each metre of road, a steep ramp. */
const [KERB, STEEPEST] = [0.3, 0.6]
/** Where the car is felt for, as when it is driven: its nose, its sides and the height of a bumper. */
const [NOSE, SIDES, BUMPER] = [2, [-0.8, 0, 0.8], 0.6]
/** Metres kept to what is in the way. */
const MARGIN = 0.35
/** Metres that a straight look may miss the way of the nose by. */
const STRAIGHT = 0.1
/** Seconds that the car waits for its way: a garage that opens to it needs them. */
const PATIENCE = 2

const DOWN = new Vector3(0, -1, 0)
const [from, to] = [new Vector3(), new Vector3()]
const offChord = (p: Point, a: Point, b: Point) => {
  from.set(...a)
  to.set(...b).sub(from)
  const along = new Vector3(...p).sub(from)
  return along.addScaledVector(to, -along.dot(to) / Math.max(1e-9, to.lengthSq())).length()
}

/**
 * Drives the car along a route, and stops it before what stands in the way, which it feels for along
 * the route and not straight ahead: a bend passes close to walls, and a ramp ends at one. After a
 * while there it gives the car to its driver.
 */
export function createSelfDriving(route: Drive.ArrivalWaypoint[], probe: Probe) {
  const total = route.at(-1)!.distance
  /** Heights of the floor under the route, `FLOOR_STEP` apart. */
  const floor: number[] = []
  /** Metres since the last floor that was found, and to a step in it that no car takes. */
  let [bare, sheer, waited, started] = [0, Number.POSITIVE_INFINITY, 0, false]

  /** The car at a distance along the route, on its floor. Past the end it is where it parks. */
  const poseAt = (distance: number): Drive.CarPose => {
    const { x, z, yaw } = Drive.sampleArrival(route, Math.min(distance, total))
    return { position: [x, 0, z], yaw }
  }
  const floorAt = (distance: number) =>
    floor[Math.min(floor.length - 1, Math.max(0, Math.round(distance / FLOOR_STEP)))]!

  /** Follows the floor from where the car is: what is over or under it by a storey is another road. */
  function lookAtFloor(state: Drive.DrivingState, until: number) {
    const first = Math.floor(state.arrivalDistance / FLOOR_STEP)
    while (floor.length <= first) floor.push(state.position[1])
    while (floor.length * FLOOR_STEP <= until && sheer === Number.POSITIVE_INFINITY) {
      const distance = floor.length * FLOOR_STEP
      const known = floor.at(-1)!
      const past = Math.max(0, distance - total)
      const [x, , z] = Drive.carPoint(poseAt(distance), 0, past, 0)
      const depth = probe.cast(from.set(x, known + 1, z), DOWN, 2.6, true)
      bare += FLOOR_STEP
      if (Number.isFinite(depth)) {
        const height = known + 1 - depth
        if (Math.abs(height - known) > KERB + STEEPEST * bare) {
          sheer = distance
          return
        }
        bare = 0
        floor.push(height)
      } else floor.push(known)
    }
  }

  /** Free metres of the route ahead of the bumper. */
  function clearance(state: Drive.DrivingState) {
    const here = state.arrivalDistance
    const reach = Math.min(total, here + 4 + state.speed ** 2 / 22)
    lookAtFloor(state, reach + NOSE)
    let free = sheer - here - Drive.WHEELBASE / 2
    const nose = (distance: number, side: number, ahead = NOSE): Point => {
      const pose = poseAt(distance)
      pose.position[1] = floorAt(distance + ahead)
      return Drive.carPoint(pose, side, ahead, BUMPER)
    }
    const look = (a: Point, b: Point) => {
      from.set(...a)
      const far = to
        .set(...b)
        .sub(from)
        .length()
      if (far < 1e-6) return 1
      return Math.min(1, probe.cast(from.clone(), to.clone().normalize(), far, false) / far)
    }
    // What the car stands in at the start is behind its nose.
    if (!started && SIDES.some((side) => look(nose(here, side, -NOSE), nose(here, side)) < 1))
      return 0
    started = true
    const count = Math.max(1, Math.ceil((reach - here) / NOSE_STEP))
    const places = Array.from({ length: count + 1 }, (_, i) => here + ((reach - here) * i) / count)
    for (const side of SIDES) {
      const points = places.map((distance) => nose(distance, side))
      for (let i = 0; i < count && places[i]! - here < free; ) {
        let j = i + 1
        const straight = (end: number) =>
          points.slice(i + 1, end).every((p) => offChord(p, points[i]!, points[end]!) < STRAIGHT)
        while (j < count && straight(j + 1)) j++
        const part = look(points[i]!, points[j]!)
        if (part < 1) free = Math.min(free, places[i]! - here + part * (places[j]! - places[i]!))
        i = j
      }
    }
    return Math.max(0, free - MARGIN)
  }

  return {
    step(state: Drive.DrivingState, dt: number, ground: Drive.GroundSample) {
      const next = Drive.stepAutoArrival(state, route, dt, {
        ...ground,
        clearAhead: clearance(state),
      })
      waited = next.phase === 'auto-arriving' && next.speed === 0 ? waited + dt : 0
      if (waited > PATIENCE) Object.assign(next, { phase: 'driving', gear: 'P' })
      return next
    },
  }
}
