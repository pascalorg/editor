import { Box3, Vector3 } from 'three'
import {
  type ArrivalWaypoint,
  type CarPose,
  carPoint,
  type DrivingState,
  sampleArrival,
  type Vec3,
} from './driving-physics'

export type Cast = {
  /** Distance to the nearest surface that is level (`floor`) or upright. */
  (from: Vector3, direction: Vector3, far: number, floor: boolean): number
  /** The same for rays that stay in a box: only what reaches into it is tried. */
  within?: (box: Box3) => Cast
}

/** Metres from the middle of the car to where it is felt for: its bumpers are 0.38 m past it. */
export const NOSE = 2
/** Metres kept from there to what is in the way. The brakes keep another 0.3. */
export const MARGIN = 0.35
/** Metres from the axis to the flanks. */
const HALF_WIDTH = 0.9
/** Felt along from flank to flank, 7.5 cm each: a bollard of 10 cm has no place between two looks. */
const LANES = 24
const SIDES = Array.from({ length: LANES + 1 }, (_, i) => HALF_WIDTH * ((2 * i) / LANES - 1))
/** Metres over the floor: a bumper, and lower than any wall but over a kerb of 15 cm. */
const HEIGHTS = [0.6, 0.25]

/** Metres between two looks at the floor, and between two places of the nose. */
export const [FLOOR_STEP, NOSE_STEP] = [0.2, 0.5]
/** Metres a wheel goes up and down at once. Missing floor samples never widen this step. */
const [KERB, DROP] = [0.25, 0.42]
/** Metres that the floor is followed for ahead of a driver. Farther on it is taken to go on alike. */
const FOLLOWED = 6
/** Metres that a straight look may miss the way of the nose by. */
const STRAIGHT = 0.05

const DOWN = new Vector3(0, -1, 0)
const [from, to, chord, along] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()]
/** Metres about a box of rays, for what they run along the side of. */
const ROUNDING = 0.01

/** Rays that stay between these points, or anywhere over and under them if `tall`. */
function between(cast: Cast, points: Vec3[], tall = false): Cast {
  if (!cast.within) return cast
  const box = new Box3()
  for (const point of points) box.expandByPoint(to.set(...point))
  if (tall) [box.min.y, box.max.y] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]
  return cast.within(box.expandByScalar(ROUNDING))
}

/**
 * The next floor of a road, a `FLOOR_STEP` on from one of a `known` height. What is over or under it
 * by a storey is another road. `sheer` is 1 or -1 where it goes up or down as no car does.
 */
export function nextFloor(cast: Cast, known: number, bare: number, x: number, z: number) {
  const rise = 1 - cast(from.set(x, known + 1, z), DOWN, 2.6, true)
  if (!Number.isFinite(rise)) return { height: known, bare: bare + FLOOR_STEP, sheer: 0 }
  const sheer = rise > KERB ? 1 : rise < -DROP ? -1 : 0
  return { height: known + rise, bare: 0, sheer }
}

function look(cast: Cast, a: Vec3, b: Vec3) {
  to.set(...b).sub(from.set(...a))
  const far = to.length()
  return far < 1e-6
    ? 1
    : Math.min(1, cast(from.clone(), to.clone().divideScalar(far), far, false) / far)
}

function offChord(p: Vec3, a: Vec3, b: Vec3) {
  chord.set(...b).sub(from.set(...a))
  along.set(...p).sub(from)
  return along.addScaledVector(chord, -along.dot(chord) / Math.max(1e-9, chord.lengthSq())).length()
}

/**
 * Free metres of a way, of `reach` or else endless. `nose` is where a point of the car's nose is
 * after so many metres, so many to the left and over the floor there.
 */
export function freeWay(
  cast: Cast,
  reach: number,
  nose: (metres: number, side: number, up: number) => Vec3,
) {
  let free = Number.POSITIVE_INFINITY
  const count = Math.max(1, Math.ceil(reach / NOSE_STEP))
  const places = Array.from({ length: count + 1 }, (_, i) => (reach * i) / count)
  // The lanes lie between the flanks: where both of these go straight on, all of them do.
  const flanks = [-HALF_WIDTH, HALF_WIDTH].map((side) => places.map((at) => nose(at, side, 0)))
  const straight = (i: number, j: number) =>
    flanks.every((points) =>
      points.slice(i + 1, j).every((p) => offChord(p, points[i]!, points[j]!) < STRAIGHT),
    )
  const across = (i: number, lane: number, up: number): Vec3 => {
    const [[x, y, z], right] = [flanks[0]![i]!, flanks[1]![i]!]
    const t = lane / LANES
    return [x + (right[0] - x) * t, y + (right[1] - y) * t + up, z + (right[2] - z) * t]
  }
  for (let i = 0; i < count && places[i]! < free; ) {
    let j = i + 1
    while (j < count && straight(i, j + 1)) j++
    const ends = [i, j].flatMap((at) =>
      [0, LANES].flatMap((lane) => HEIGHTS.map((up) => across(at, lane, up))),
    )
    const swept = between(cast, ends)
    for (const up of HEIGHTS)
      for (let lane = 0; lane <= LANES; lane++) {
        const part = look(swept, across(i, lane, up), across(j, lane, up))
        if (part < 1) free = Math.min(free, places[i]! + part * (places[j]! - places[i]!))
      }
    i = j
  }
  return free
}

/** Whether the car stands across something, on a floor that rises by `lift` from it to its nose. */
export function isAcross(cast: Cast, car: CarPose, lift: number) {
  const at = (side: number, end: number, up: number) =>
    carPoint(car, side, end * NOSE, up + end * lift)
  const corners = [-HALF_WIDTH, HALF_WIDTH].flatMap((side) =>
    [-1, 1].flatMap((end) => HEIGHTS.map((up) => at(side, end, up))),
  )
  const swept = between(cast, corners)
  return HEIGHTS.some((up) =>
    SIDES.some((side) => look(swept, at(side, -1, up), at(side, 1, up)) < 1),
  )
}

/** Free metres straight ahead of the bumper of a car that is driven, or behind it. */
export function clearanceOf(everywhere: Cast, state: DrivingState, way: 1 | -1) {
  const far = 4 + state.speed ** 2 / 22
  const reach = Math.min(far, FOLLOWED)
  const point = (metres: number, side: number, height: number): Vec3 => {
    const [x, , z] = carPoint(state, side, way * (NOSE + metres), 0)
    return [x, height, z]
  }
  const corners = [-HALF_WIDTH, HALF_WIDTH].flatMap((side) =>
    [-NOSE, far + FLOOR_STEP].map((metres) => point(metres, side, 0)),
  )
  // The road too is looked for among these only, at whatever height it goes on.
  const cast = between(everywhere, corners, true)
  const floorAhead = (known: number, bare: number, metres: number) => {
    const [x, , z] = point(metres, 0, 0)
    return nextFloor(cast, known, bare, x, z)
  }
  // Anchor at the real road height under the car's center (the damped chassis height lags behind
  // steep uphill ramps by >25 cm), then follow the floor smoothly out to the nose.
  const under = floorAhead(state.position[1], 0, -NOSE)
  let noseHeight =
    Math.abs(under.height - state.position[1]) < 0.8 ? under.height : state.position[1]
  let noseBare = under.bare
  let sheer = Number.POSITIVE_INFINITY
  for (let m = -NOSE + FLOOR_STEP; m <= 1e-6; m += FLOOR_STEP) {
    const step = floorAhead(noseHeight, noseBare, m)
    if (step.sheer > 0) {
      sheer = 0
      break
    }
    noseHeight = step.height
    noseBare = step.bare
  }
  let next = { height: noseHeight, bare: noseBare, sheer: 0 }
  const floor = [noseHeight]
  const follow = (until: number) => {
    while (floor.length * FLOOR_STEP <= until + FLOOR_STEP && sheer === Number.POSITIVE_INFINITY) {
      next = floorAhead(floor.at(-1)!, next.bare, floor.length * FLOOR_STEP)
      if (next.sheer > 0) sheer = (floor.length - 1) * FLOOR_STEP
      else floor.push(next.height)
    }
  }
  const heightAt = (metres: number) =>
    floor[Math.min(floor.length - 1, Math.round(metres / FLOOR_STEP))]!
  follow(reach)
  let free = freeWay(cast, reach, (metres, side, up) => point(metres, side, heightAt(metres) + up))
  if (Math.min(free, sheer) === Number.POSITIVE_INFINITY && far > reach) {
    const [last, grade] = [heightAt(reach), heightAt(reach) - heightAt(reach - 1)]
    const height = (metres: number, up: number) => last + up + grade * (metres - reach)
    const at = (metres: number, side: number, up: number) => point(metres, side, height(metres, up))
    const ends = [reach, far].flatMap((metres) =>
      [-HALF_WIDTH, HALF_WIDTH].flatMap((side) => HEIGHTS.map((up) => at(metres, side, up))),
    )
    const swept = between(cast, ends)
    for (const up of HEIGHTS) {
      for (const side of SIDES) {
        const part = look(swept, at(reach, side, up), at(far, side, up))
        if (part === 1) continue
        const metres = reach + part * (far - reach)
        follow(metres)
        // Inside of a ramp, or under a road that climbs, it is no wall to the car.
        if (heightAt(metres) < height(metres, up)) free = Math.min(free, metres)
      }
    }
  }
  free = Math.min(free, sheer)
  return Math.max(0, free - MARGIN)
}

/**
 * Height at the start of the route of the road that leads from there to the car, followed back from
 * it. A roof over the start is no part of that road.
 */
function roadAtStart(cast: Cast, car: CarPose, route: ArrivalWaypoint[]) {
  let [height, bare] = [car.position[1], 0]
  for (let metres = route.at(-1)!.distance; metres > 0; metres -= FLOOR_STEP) {
    const { x, z } = sampleArrival(route, metres)
    const next = nextFloor(cast, height, bare, x, z)
    // The top of a wall ends before it is believed. A terrace goes on.
    if (next.sheer) bare += FLOOR_STEP
    else [height, bare] = [next.height, next.bare]
  }
  return height
}

/** Where the car waits at the start of its route: at the height of the scene's gates, if any. */
export function atGates(cast: Cast, car: CarPose, route: ArrivalWaypoint[]): CarPose {
  const { x, z, yaw } = route[0]!
  const { arrival } = car
  const heights = arrival ? [arrival.position[1], arrival.drawnAt ?? arrival.position[1]] : []
  let [height] = heights
  // Gates under a canopy are taken for gates on top of it, as those of a deck are.
  if (height === undefined || Math.abs(height - heights[1]!) > 1) {
    const road = roadAtStart(cast, car, route)
    const off = (y: number) => Math.abs(y - road)
    height = heights.length ? heights.reduce((a, b) => (off(b) < off(a) ? b : a)) : road
  }
  return { position: [x, height!, z], yaw }
}
