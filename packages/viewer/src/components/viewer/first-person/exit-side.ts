import { Vector3 } from 'three'
import type { createProbe } from './drive-probe'
import * as Drive from './driving-physics'
import { walkSize } from './walk-scale'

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
const [DOWN, UP] = [new Vector3(0, -1, 0), new Vector3(0, 1, 0)]
/** Metres of air around the body of who stands there. */
const AIR = 0.03
/** Ways to look from the middle of the walker, for what its body would be in. */
const AROUND = 8

/**
 * How much of the room it takes there is where the driver would stand on that side: 1 is enough, and
 * 0 is where the body of a walker has no place, or no floor to stand on.
 */
function roomBeside(car: Drive.CarPose, exit: Drive.ExitCarOptions, probe: Probe, scale: number) {
  const { side = 1 } = exit
  const { capsule, height } = walkSize(scale).stand
  const body = capsule[0] + AIR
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
  if (elbow < body) return 0
  const stand = Drive.besideCar(car, 0, side)
  const [x, y, z] = stand
  if (probe.cast(new Vector3(x, y + STEP, z), UP, height - STEP, true) < height - STEP) return 0
  for (let i = 0; i < AROUND; i++) {
    if (free(stand, car.yaw + (i * 2 * Math.PI) / AROUND, body) < body) return 0
  }
  const { yaw } = Drive.sampleExitCarPose(1, car, exit)
  const ahead = free(stand, yaw, FIRST_STEPS)
  return Math.min(1, elbow / ELBOW_ROOM, ahead / FIRST_STEPS)
}

/**
 * The side of the car to get out on: 1 is the driver's own, and -1 the passenger's, for a car that
 * stands against a wall. Between the two of them there would be no way to walk. Null where neither
 * side can hold who gets out, a walker of this `scale`.
 */
export function exitSide(
  car: Drive.CarPose,
  exit: Drive.ExitCarOptions,
  probe: Probe,
  scale = 1,
): 1 | -1 | null {
  const own = roomBeside(car, { ...exit, side: 1 }, probe, scale)
  if (own === 1) return 1
  const other = roomBeside(car, { ...exit, side: -1 }, probe, scale)
  if (other > own) return -1
  return own > 0 ? 1 : null
}
