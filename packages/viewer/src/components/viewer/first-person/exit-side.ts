import { Vector3 } from 'three'
import type { createProbe } from './drive-probe'
import * as Drive from './driving-physics'

type Probe = Pick<ReturnType<typeof createProbe>, 'cast'>

/** Metres to have around the middle of the body: its own 0.3, and as much to turn in. */
const ELBOW_ROOM = 0.6
/** Metres to have ahead: W is the first key that anyone tries. */
const FIRST_STEPS = 1.4
/** Metres from the axis of the car to where its flank ends, and heights that a wall or a kerb has. */
const FLANK = 0.9
const HEIGHTS = [0.35, 0.9, 1.4]
/** Looked down on from `ABOVE`, the ground is within a `STEP` of the car's, every `HANDRAIL` metres. */
const [ABOVE, STEP, HANDRAIL] = [1.6, 0.45, 0.07]
const DOWN = new Vector3(0, -1, 0)

/** How much of the room it takes there is where the driver would stand on that side: 1 is enough. */
function roomBeside(car: Drive.CarPose, exit: Drive.ExitCarOptions, probe: Probe) {
  const { side = 1 } = exit
  const free = ([x, y, z]: Drive.Vec3, yaw: number, far: number) => {
    const [dx, dz] = Drive.forwardOf(yaw)
    const ahead = new Vector3(dx, 0, dz)
    const upright = HEIGHTS.map((up) => probe.cast(new Vector3(x, y + up, z), ahead, far, false))
    // Those pass between the bars of a railing, and over an edge. Its handrail has no gaps.
    for (let d = 0; d <= far; d += HANDRAIL) {
      const from = new Vector3(x + dx * d, y + ABOVE, z + dz * d)
      const height = ABOVE - probe.cast(from, DOWN, ABOVE + STEP, true)
      if (Math.abs(height) > STEP) return Math.min(d, ...upright)
    }
    return Math.min(...upright)
  }
  // From the flank and not from where they stand: that may be inside of the wall already.
  const reach = Drive.SEAT_LEFT + Drive.EXIT_SIDESTEP - FLANK
  const flank = Drive.besideCar(car, 0, side, FLANK)
  const elbow = free(flank, car.yaw + (side * Math.PI) / 2, reach + ELBOW_ROOM) - reach
  if (elbow <= 0) return 0
  const { yaw } = Drive.sampleExitCarPose(1, car, exit)
  const ahead = free(Drive.besideCar(car, 0, side), yaw, FIRST_STEPS)
  return Math.min(1, elbow / ELBOW_ROOM, ahead / FIRST_STEPS)
}

/**
 * The side of the car to get out on: 1 is the driver's own, and -1 the passenger's, for a car that
 * stands against a wall. Between the two of them there would be no way to walk.
 */
export function exitSide(car: Drive.CarPose, exit: Drive.ExitCarOptions, probe: Probe): 1 | -1 {
  const own = roomBeside(car, { ...exit, side: 1 }, probe)
  return own < 1 && roomBeside(car, { ...exit, side: -1 }, probe) > own ? -1 : 1
}
