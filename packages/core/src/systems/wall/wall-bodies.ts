import type { WallNode } from '../../schema'
import { getWallArcData, getWallChordFrame } from './wall-curve'
import { getWallFaceOffsets } from './wall-frame'

/**
 * How far one wall runs inside another, worked out from the two shapes: the middle of a wall is a
 * line or an arc, its body the strip between two of them. What is asked is where the middle of the
 * thinner one is in the body of the other, both going the same way there.
 */

// Walls within about 1° of each other count as parallel.
export const PARALLEL_SINE = Math.sin(Math.PI / 180)
/** A middle this near a face is on it, not inside. */
export const FACE_REACH = 1e-4

type Vec = readonly [number, number]
type Line = { at: Vec; dir: Vec; length: number }
type Arc = { center: Vec; radius: number; from: number; sign: 1 | -1; length: number }
type Body = { middle: Line | Arc; half: number; box: readonly [number, number, number, number] }

const TURN = 2 * Math.PI
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1]
const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1]]
const ray = (angle: number): Vec => [Math.cos(angle), Math.sin(angle)]
const isArc = (middle: Line | Arc): middle is Arc => 'radius' in middle
/** How far along an arc an angle is, past its end if it is not on it. */
const onArc = ({ from, sign, radius }: Arc, angle: number) => {
  const turned = ((angle - from) * sign) % TURN
  return (turned < 0 ? turned + TURN : turned) * radius
}

const bodies = new WeakMap<WallNode, Body>()

function bodyOf(wall: WallNode): Body {
  const known = bodies.get(wall)
  if (known) return known
  const { a, b } = getWallFaceOffsets(wall)
  const half = Math.abs(a - b) / 2
  const off = (a + b) / 2
  const chord = getWallChordFrame(wall)
  const normal: Vec = [chord.normal.x, chord.normal.y]
  const arc = getWallArcData(wall)
  let middle: Line | Arc
  let points: Vec[]
  if (arc) {
    // Its normal points at the centre where it turns left, and away from it where it turns right.
    const sign = arc.delta > 0 ? 1 : -1
    const radius = Math.max(1e-9, arc.radius - off * sign)
    middle = {
      center: [arc.center.x, arc.center.y],
      radius,
      from: arc.startAngle,
      sign,
      length: Math.abs(arc.delta) * radius,
    }
    const own = middle
    points = [arc.startAngle, arc.startAngle + arc.delta, 0, TURN / 4, TURN / 2, -TURN / 4]
      .filter((angle, i) => i < 2 || onArc(own, angle) <= own.length)
      .map((angle) => {
        const [x, z] = ray(angle)
        return [own.center[0] + x * radius, own.center[1] + z * radius]
      })
  } else {
    middle = {
      at: [wall.start[0] + normal[0] * off, wall.start[1] + normal[1] * off],
      dir: [chord.tangent.x, chord.tangent.y],
      length: chord.length,
    }
    const { at, dir, length } = middle
    points = [at, [at[0] + dir[0] * length, at[1] + dir[1] * length]]
  }
  const [xs, zs] = [points.map(([x]) => x), points.map(([, z]) => z)]
  const box = [
    Math.min(...xs) - half,
    Math.min(...zs) - half,
    Math.max(...xs) + half,
    Math.max(...zs) + half,
  ] as const
  const body = { middle, half, box }
  bodies.set(wall, body)
  return body
}

/** Whether two walls are near enough for anything else to be asked of them. */
export function wallsNear(one: WallNode, other: WallNode): boolean {
  const [a, b] = [bodyOf(one).box, bodyOf(other).box]
  return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]
}

function placeOn(middle: Line | Arc, s: number): { at: Vec; going: Vec } {
  if (!isArc(middle)) {
    const { at, dir } = middle
    return { at: [at[0] + dir[0] * s, at[1] + dir[1] * s], going: dir }
  }
  const { center, radius, from, sign } = middle
  const [x, z] = ray(from + (sign * s) / radius)
  return { at: [center[0] + x * radius, center[1] + z * radius], going: [-z * sign, x * sign] }
}

/** Whether a middle that is `at` a point, `going` some way, runs inside a body there. */
function runsInside({ at, going }: { at: Vec; going: Vec }, { middle, half }: Body): boolean {
  if (!isArc(middle)) {
    const from = sub(at, middle.at)
    const along = dot(from, middle.dir)
    const across = from[1] * middle.dir[0] - from[0] * middle.dir[1]
    const sine = going[0] * middle.dir[1] - going[1] * middle.dir[0]
    return (
      along >= 0 &&
      along <= middle.length &&
      Math.abs(across) < half - FACE_REACH &&
      Math.abs(sine) <= PARALLEL_SINE
    )
  }
  const from = sub(at, middle.center)
  const distance = Math.hypot(from[0], from[1])
  return (
    Math.abs(distance - middle.radius) < half - FACE_REACH &&
    onArc(middle, Math.atan2(from[1], from[0])) <= middle.length &&
    Math.abs(dot(going, from)) <= PARALLEL_SINE * distance
  )
}

const roots = (a: number, b: number, c: number): number[] => {
  if (Math.abs(a) < 1e-12) return Math.abs(b) < 1e-12 ? [] : [-c / b]
  const under = b * b - 4 * a * c
  if (under < 0) return []
  const root = Math.sqrt(under)
  return [(-b - root) / (2 * a), (-b + root) / (2 * a)]
}

/** The places along a middle where it can come into a body, leave it, or turn away from it. */
function changesOf(middle: Line | Arc, { middle: other, half }: Body): number[] {
  const width = half - FACE_REACH
  if (!isArc(middle)) {
    const { at, dir } = middle
    const crossing = (point: Vec, normal: Vec) =>
      roots(0, dot(dir, normal), dot(sub(at, point), normal))
    if (!isArc(other)) {
      const normal: Vec = [-other.dir[1], other.dir[0]]
      const past = (by: number, way: Vec): Vec => [
        other.at[0] + way[0] * by,
        other.at[1] + way[1] * by,
      ]
      return [
        ...crossing(other.at, other.dir),
        ...crossing(past(other.length, other.dir), other.dir),
        ...crossing(past(width, normal), normal),
        ...crossing(past(-width, normal), normal),
      ]
    }
    const from = sub(at, other.center)
    const along = dot(from, dir)
    const square = dot(from, from)
    const circle = (radius: number) =>
      radius > 0 ? roots(1, 2 * along, square - radius * radius) : []
    const aside = Math.sqrt(Math.max(0, square - along * along))
    const turned = (aside * PARALLEL_SINE) / Math.sqrt(1 - PARALLEL_SINE ** 2)
    return [
      ...circle(other.radius + width),
      ...circle(other.radius - width),
      ...arcEnds(other).flatMap((normal) => crossing(other.center, normal)),
      -along - turned,
      -along + turned,
    ]
  }
  const { center, radius } = middle
  /** Where the arc's point x·X + z·Z, measured from its centre, is `value`. */
  const angles = ([x, z]: Vec, value: number) => {
    const most = Math.hypot(x, z)
    if (most < 1e-12 || Math.abs(value) > most) return []
    const [middleAngle, half] = [Math.atan2(z, x), Math.acos(value / most)]
    return [middleAngle - half, middleAngle + half]
  }
  const crossing = (point: Vec, normal: Vec) =>
    angles([normal[0] * radius, normal[1] * radius], dot(sub(point, center), normal))
  let found: number[]
  if (!isArc(other)) {
    const { at, dir, length } = other
    const normal: Vec = [-dir[1], dir[0]]
    const past = (by: number, way: Vec): Vec => [at[0] + way[0] * by, at[1] + way[1] * by]
    found = [
      ...crossing(at, dir),
      ...crossing(past(length, dir), dir),
      ...crossing(past(width, normal), normal),
      ...crossing(past(-width, normal), normal),
      // An arc goes the way of a line where its own ray is square to it.
      ...angles(dir, PARALLEL_SINE),
      ...angles(dir, -PARALLEL_SINE),
    ]
  } else {
    const apart = sub(center, other.center)
    const square = dot(apart, apart)
    const circle = (r: number) =>
      r > 0
        ? angles([2 * radius * apart[0], 2 * radius * apart[1]], r * r - square - radius * radius)
        : []
    const distance = Math.sqrt(square)
    const p = PARALLEL_SINE ** 2
    found = [
      ...circle(other.radius + width),
      ...circle(other.radius - width),
      ...arcEnds(other).flatMap((normal) => crossing(other.center, normal)),
      ...(distance < 1e-9
        ? []
        : roots(square, 2 * p * radius * distance, p * (square + radius * radius) - square)
            .filter((cosine) => Math.abs(cosine) <= 1)
            .flatMap((cosine) => angles(apart, cosine * distance))),
    ]
  }
  return found.map((angle) => onArc(middle, angle))
}

/** Square to the rays an arc starts and ends on. */
const arcEnds = ({ from, sign, length, radius }: Arc): Vec[] =>
  [from, from + (sign * length) / radius].map((angle) => {
    const [x, z] = ray(angle)
    return [-z, x]
  })

/** The longest stretch of one wall's middle that runs inside the other's body. */
function longestInside(thin: Body, thick: Body): number {
  const { middle } = thin
  const { length } = middle
  const cuts = changesOf(middle, thick).filter((s) => s > 0 && s < length)
  const stations = [0, ...cuts.sort((a, b) => a - b), length]
  let longest = 0
  let run = 0
  for (const [i, to] of stations.entries()) {
    if (!i) continue
    const from = stations[i - 1]!
    if (to - from < 1e-9) continue
    run = runsInside(placeOn(middle, (from + to) / 2), thick) ? run + to - from : 0
    longest = Math.max(longest, run)
  }
  return longest
}

/** The same line or the same circle: what they share is told by where each begins and ends. */
const sameCourse = (a: Line | Arc, b: Line | Arc) =>
  isArc(a) &&
  isArc(b) &&
  Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]) <= FACE_REACH &&
  Math.abs(a.radius - b.radius) <= FACE_REACH

/**
 * Whether two walls, one of them curved, share a length of wall: at least `shortest`. A curve that
 * only brushes another wall leaves it within that wall's thickness, and is not built in it.
 */
export function curvesShareLength(one: WallNode, other: WallNode, shortest: number): boolean {
  const [a, b] = [bodyOf(one), bodyOf(other)]
  const shares = (thin: Body, thick: Body) => {
    const enough = sameCourse(thin.middle, thick.middle)
      ? shortest
      : Math.max(shortest, Math.min(2 * thick.half, thin.middle.length * 0.99))
    return longestInside(thin, thick) >= enough
  }
  if (Math.abs(a.half - b.half) < 1e-9) return shares(a, b) || shares(b, a)
  return a.half < b.half ? shares(a, b) : shares(b, a)
}
