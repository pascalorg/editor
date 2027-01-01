import type { createProbe } from './drive-probe'
import * as Drive from './driving-physics'
import { FLOOR_STEP, freeWay, isAcross, MARGIN, NOSE, nextFloor } from './way-ahead'

type Probe = Pick<ReturnType<typeof createProbe>, 'cast'> &
  Partial<Pick<ReturnType<typeof createProbe>, 'batch'>>

/** Seconds that the car waits for its way: a garage that opens to it needs them. */
const PATIENCE = 2

/**
 * Drives the car along a route, and stops it before what stands in the way, which it feels for along
 * the route and not straight ahead: a bend passes close to walls, and a ramp ends at one. After a
 * while there it gives the car to its driver.
 */
export function createSelfDriving(route: Drive.ArrivalWaypoint[], probe: Probe) {
  const total = route.at(-1)!.distance
  /** Heights of the floor under the route, `FLOOR_STEP` apart. */
  const floor: number[] = []
  /** Metres since the last floor that was found. */
  let [bare, waited, started] = [0, 0, false]
  /** Metres of the route that end at a step in the floor that no car takes. */
  let sheer = Number.POSITIVE_INFINITY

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
      const past = Math.max(0, distance - total)
      const [x, , z] = Drive.carPoint(poseAt(distance), 0, past, 0)
      const next = nextFloor(probe.cast, floor.at(-1)!, bare, x, z)
      if (next.sheer) {
        // Its nose stays before a wall, and its front wheels on the edge of a terrace.
        sheer = distance - (next.sheer > 0 ? FLOOR_STEP + NOSE : Drive.WHEELBASE / 2)
        return
      }
      bare = next.bare
      floor.push(next.height)
    }
  }

  /** Free metres of the route ahead of the bumper. */
  function clearance(state: Drive.DrivingState) {
    const here = state.arrivalDistance
    const reach = Math.min(total, here + 4 + state.speed ** 2 / 22) - here
    lookAtFloor(state, here + reach + NOSE)
    // What the car stands in at the start is behind its nose.
    const lift = floorAt(here + NOSE) - state.position[1]
    if (!started && isAcross(probe.cast, state, lift)) return 0
    started = true
    const free = freeWay(probe.cast, reach, (metres, side, up) => {
      const pose = poseAt(here + metres)
      pose.position[1] = floorAt(here + metres + NOSE)
      return Drive.carPoint(pose, side, NOSE, up)
    })
    return Math.max(0, Math.min(free, sheer - here) - MARGIN)
  }

  return {
    step(state: Drive.DrivingState, dt: number, ground: Drive.GroundSample) {
      const look = () => clearance(state)
      const clearAhead = probe.batch ? probe.batch(look) : look()
      const next = Drive.stepAutoArrival(state, route, dt, { ...ground, clearAhead })
      waited = next.phase === 'auto-arriving' && next.speed === 0 ? waited + dt : 0
      if (waited > PATIENCE) Object.assign(next, { phase: 'driving', gear: 'P' })
      return next
    },
  }
}
