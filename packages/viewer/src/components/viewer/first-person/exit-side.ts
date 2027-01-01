import { Vector3 } from 'three'
import type { createProbe } from './drive-probe'
import * as Drive from './driving-physics'
import { walkSize } from './walk-scale'

type Probe = Pick<ReturnType<typeof createProbe>, 'cast'> &
  Partial<Pick<ReturnType<typeof createProbe>, 'capsuleClear' | 'batch'>>

/** Metres to have around the middle of the body: its own 0.3, and as much to turn in. */
const ELBOW_ROOM = 0.6
/** Metres to have ahead: W is the first key that anyone tries. */
const FIRST_STEPS = 1.4
/** Metres from the axis of the car to where its flank ends, and heights that a wall or a kerb has. */
const FLANK = 0.9
const HEIGHTS = [0.35, 0.9, 1.4]
/** Looked down on from `ABOVE`, the ground is within a `STEP` of where one stands, every `HANDRAIL` metres. */
const [ABOVE, STEP, HANDRAIL] = [1.6, 0.45, 0.07]
const [DOWN, UP] = [new Vector3(0, -1, 0), new Vector3(0, 1, 0)]
/** Metres of air around the body of who stands there. */
const AIR = 0.03
/** Ways to look from the middle of the walker, for what its body would be in. */
const AROUND = 8

/** Where the driver gets out: the side of the car, and the height of the floor they stand on there. */
export type Landing = { side: 1 | -1; landingY: number }

type Head = { upper: Vector3; landingY: number; body: number; height: number; yaw: number }

/**
 * Whether the head and the shoulders are in nothing, for a probe that has rays only: up through the
 * body, and out through the dome of its head where a beam may be beside it.
 */
function headIsClear(cast: Probe['cast'], { upper, landingY, body, height, yaw }: Head) {
  /** `out` is 0 in the middle, 1 at the rim. */
  const clears = (dx: number, dz: number, out: number) => {
    const top = Math.max(landingY + height - body, upper.y) + body * Math.sqrt(1 - out * out)
    const far = top - landingY - STEP
    const from = new Vector3(upper.x + dx * body * out, landingY + STEP, upper.z + dz * body * out)
    return cast(from, UP, far, true) >= far
  }
  if (!clears(0, 0, 0)) return false
  for (let i = 0; i < AROUND; i++) {
    const [dx, dz] = Drive.forwardOf(yaw + (i * 2 * Math.PI) / AROUND)
    if (![0.35, 0.65, 0.85, 1].every((out) => clears(dx, dz, out))) return false
    for (let dy = 0.04; dy < body - 0.01; dy += 0.04) {
      const r = Math.sqrt(body * body - dy * dy)
      const from = new Vector3(upper.x, upper.y + dy, upper.z)
      if (cast(from, new Vector3(dx, 0, dz), r, false) < r) return false
    }
  }
  return true
}

/**
 * The floor where the driver would stand on that side, and how much of the room it takes there is: 1
 * is enough, and 0 is where the body of a walker has no place. Null without a floor within a step.
 */
function roomBeside(car: Drive.CarPose, exit: Drive.ExitCarOptions, probe: Probe, scale: number) {
  const { side = 1 } = exit
  const { capsule, height, rest } = walkSize(scale).stand
  const body = capsule[0] + AIR
  const halfLen = capsule[1] / 2
  const upperCenter = rest + halfLen
  const lowerCenter = rest - halfLen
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
  const [x, road, z] = Drive.besideCar(car, 0, side)
  const landingY =
    road + ABOVE - probe.cast(new Vector3(x, road + ABOVE, z), DOWN, ABOVE + STEP, true)
  if (!(Math.abs(landingY - road) <= STEP)) return null
  const landing = { side, landingY }
  // From the flank and not from where they stand: that may be inside of the wall already. And over
  // the higher of the two floors, for the edge between them is no wall.
  const reach = Drive.SEAT_LEFT + Drive.EXIT_SIDESTEP - FLANK
  const flank = Drive.besideCar(car, 0, side, FLANK)
  flank[1] = Math.max(road, landingY)
  const elbow = free(flank, car.yaw + (side * Math.PI) / 2, reach + ELBOW_ROOM) - reach
  if (elbow < body) return { ...landing, room: 0 }
  const stand: Drive.Vec3 = [x, landingY, z]
  for (let i = 0; i < AROUND; i++)
    if (free(stand, car.yaw + (i * 2 * Math.PI) / AROUND, body) < body)
      return { ...landing, room: 0 }
  const lower = new Vector3(x, landingY + lowerCenter, z)
  const upper = new Vector3(x, landingY + upperCenter, z)
  const clear = probe.capsuleClear
    ? probe.capsuleClear(lower, upper, body)
    : headIsClear(probe.cast, { upper, landingY, body, height, yaw: car.yaw })
  if (!clear) return { ...landing, room: 0 }
  const { yaw } = Drive.sampleExitCarPose(1, car, { ...exit, standGroundY: landingY })
  const ahead = free(stand, yaw, FIRST_STEPS)
  return { ...landing, room: Math.min(1, elbow / ELBOW_ROOM, ahead / FIRST_STEPS) }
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
): Landing | null {
  const beside = (side: 1 | -1) => roomBeside(car, { ...exit, side }, probe, scale)
  const look = () => {
    const own = beside(1)
    return [own, own?.room === 1 ? null : beside(-1)] as const
  }
  const [own, other] = probe.batch ? probe.batch(look) : look()
  const best = (other?.room ?? 0) > (own?.room ?? 0) ? other : own
  return best?.room ? { side: best.side, landingY: best.landingY } : null
}
