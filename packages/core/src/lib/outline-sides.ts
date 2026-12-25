import { TUNING } from '../tuning'

type Point = readonly [number, number]
type Moved = [number, number]

/** One side of an outline: from one of its corners to the next, over what lies between them. */
export type OutlineSide = {
  /** Places in the outline of its two corners. */
  from: number
  to: number
  /** The points between them, in order. */
  between: number[]
  /** It is more than the straight line between its corners. */
  curved: boolean
}
export type OutlineSides = { corners: number[]; sides: OutlineSide[] }

const at = <T>(ring: readonly T[], index: number) => ring[(index + ring.length) % ring.length]!
const apart = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1])

const lengthOf = (run: readonly Point[]) =>
  run.reduce((sum, point, i) => sum + (i ? apart(run[i - 1]!, point) : 0), 0)

/** A run without the points that lie nearer than `near` to the one before. */
function spaced(run: readonly Point[], near: number): Point[] {
  const kept: Point[] = []
  for (const point of run) if (!kept.length || apart(kept.at(-1)!, point) >= near) kept.push(point)
  return kept
}

/** How far the outline turns at each of its points, in radians, whatever small steps it takes there. */
function turnsOf(ring: readonly Point[], near: number): number[] {
  const beside = (from: number, step: 1 | -1) => {
    let k = 1
    while (k < ring.length - 1 && apart(ring[from]!, at(ring, from + step * k)) < near) k++
    return at(ring, from + step * k)
  }
  return ring.map((point, i) => {
    const [before, after] = [beside(i, -1), beside(i, 1)]
    const [ax, az] = [point[0] - before[0], point[1] - before[1]]
    const [bx, bz] = [after[0] - point[0], after[1] - point[1]]
    return Math.abs(Math.atan2(ax * bz - az * bx, ax * bx + az * bz))
  })
}

function sidesBetween(ring: readonly Point[], picked: readonly number[]): OutlineSides {
  const corners = [...picked].sort((a, b) => a - b)
  const near = TUNING.outline.sameCornerM
  return {
    corners,
    sides: corners.map((from, i) => {
      const to = at(corners, i + 1)
      const length = (to - from + ring.length) % ring.length || ring.length
      const between = Array.from({ length: length - 1 }, (_, k) => (from + 1 + k) % ring.length)
      const ends = [ring[from]!, ring[to]!]
      return {
        from,
        to,
        between,
        curved: between.some((i) => ends.every((end) => apart(end, ring[i]!) >= near)),
      }
    }),
  }
}

/** Of these points, the ones that turn most, none nearer to another than `near`. */
function apartFrom(ring: readonly Point[], points: number[], turns: number[], near: number) {
  const kept: number[] = []
  for (const i of points.sort((a, b) => turns[b]! - turns[a]! || a - b))
    if (kept.every((k) => apart(ring[k]!, ring[i]!) >= near)) kept.push(i)
  return kept
}

/**
 * The corners and sides a person sees in an outline, which is stored as points only. A corner is
 * where it really turns. A longer run of points that hardly turn is a curve: one side. A curve that
 * nearly closes (a round stair), and every curve of an outline with fewer than three corners (a
 * circle, a painted patch), takes some of its points as corners, evenly spread.
 * `known` are the corners it had a moment ago, which stay while they account for every real one: the
 * dots of a circle that has been pulled do not jump at the release.
 */
export function outlineSides(ring: readonly Point[], known?: readonly number[]): OutlineSides {
  const {
    cornerDeg,
    sameCornerM: near,
    curvePoints,
    curveReach,
    leastCorners,
    mostCorners,
  } = TUNING.outline
  const all = ring.map((_, i) => i)
  if (ring.length <= leastCorners) return sidesBetween(ring, all)
  const turns = turnsOf(ring, near)
  const sharp = apartFrom(
    ring,
    all.filter((i) => turns[i]! >= (cornerDeg * Math.PI) / 180),
    turns,
    near,
  )
  const stands = (i: number) => known!.some((k) => k === i || apart(ring[k]!, ring[i]!) < near)
  if (known?.length && known.every((k) => k < ring.length) && sharp.every(stands))
    return sidesBetween(ring, known)
  // A few points in a row that hardly turn were put there by hand: each stays a corner.
  const corners = sharp.length
    ? sidesBetween(ring, sharp).sides.flatMap(({ from, to, between }) => {
        const own = between.filter((i) =>
          [from, to].every((end) => apart(ring[end]!, ring[i]!) >= near),
        )
        return own.length < curvePoints ? [from, ...apartFrom(ring, own, turns, near)] : [from]
      })
    : []
  const { sides } = sidesBetween(ring, corners.length ? corners : [0])
  const runOf = ({ from, between, to }: OutlineSide) => [from, ...between, to].map((i) => ring[i]!)
  // A curve that nearly closes would grow without measure when one of its ends is taken away.
  const split = sides.filter((side) => {
    const reach = apart(ring[side.from]!, ring[side.to]!)
    return side.curved && (corners.length < 3 || lengthOf(runOf(side)) > curveReach * reach)
  })
  if (!split.length) return sidesBetween(ring, corners)
  const whole = sides.length - split.length
  const least = Math.max(2, Math.ceil((leastCorners - whole) / split.length))
  const most = Math.max(least, Math.floor((mostCorners - whole) / split.length))
  const added = split.flatMap((side) => {
    const run = runOf(side)
    const bends = turnsOf(spaced(run, near), 0).slice(1, -1)
    const third = (Math.PI * 2) / 3
    const parts = Math.min(
      most,
      Math.max(least, Math.ceil(bends.reduce((sum, turn) => sum + turn, 0) / third)),
    )
    const length = lengthOf(run)
    const marks: number[] = []
    let walked = 0
    for (const [k, i] of side.between.entries()) {
      const step = apart(run[k]!, run[k + 1]!)
      walked += step
      // The point nearest to an even share of the way.
      if (marks.length + 1 < parts && walked >= (length * (marks.length + 1)) / parts - step / 2)
        marks.push(i)
    }
    return marks
  })
  return sidesBetween(ring, [...sides.map(({ from }) => from), ...added])
}

/**
 * The corners and sides of an outline in hand: those of the outline it was taken from (`rest`), so
 * that nothing becomes another corner under the pointer. A point it has gained is one too.
 */
export function outlineSidesInHand(
  ring: readonly Point[],
  rest: readonly Point[] | undefined,
  known?: readonly number[],
): OutlineSides {
  if (!rest || rest === ring || rest.length < 3) return outlineSides(ring, known)
  if (rest.length === ring.length) return outlineSides(rest, known)
  if (rest.length + 1 !== ring.length) return outlineSides(ring)
  const same = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1]
  const gained = ring.findIndex((point, i) => !rest[i] || !same(point, rest[i]!))
  return sidesBetween(ring, [
    ...outlineSides(rest, known).corners.map((i) => (i < gained ? i : i + 1)),
    gained,
  ])
}

/** The middle of a side, along its way, and the point of the outline it comes after. */
export function sideMiddle(
  ring: readonly Point[],
  { from, to, between }: OutlineSide,
): { point: Moved; after: number } {
  const places = [from, ...between, to]
  const run = places.map((i) => ring[i]!)
  let left = lengthOf(run) / 2
  for (let i = 1; i < run.length; i++) {
    const [a, b] = [run[i - 1]!, run[i]!]
    const length = apart(a, b)
    if (left <= length && length > 0) {
      const t = left / length
      return { point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], after: places[i - 1]! }
    }
    left -= length
  }
  return { point: [...run[0]!], after: from }
}

/**
 * An outline with some of its corners put elsewhere. A curve goes with its ends: turned, scaled and
 * moved by the one similarity that takes its old ends to its new ones, so it stays the same curve.
 */
export function moveOutlineCorners(
  ring: readonly Point[],
  { sides }: OutlineSides,
  moved: ReadonlyMap<number, Point>,
): Moved[] {
  const next = ring.map((point, i): Moved => {
    const [x, z] = moved.get(i) ?? point
    return [x, z]
  })
  for (const { from, to, between } of sides) {
    if (!between.length || (!moved.has(from) && !moved.has(to))) continue
    const [a, b, c, d] = [ring[from]!, ring[to]!, next[from]!, next[to]!]
    const [x, z] = [b[0] - a[0], b[1] - a[1]]
    const [u, v] = [d[0] - c[0], d[1] - c[1]]
    const square = x * x + z * z
    // Ends on one another give no direction: the curve goes along as it is.
    const [cos, sin] =
      square > 1e-12 ? [(u * x + v * z) / square, (v * x - u * z) / square] : [1, 0]
    for (const i of between) {
      const [px, pz] = [ring[i]![0] - a[0], ring[i]![1] - a[1]]
      next[i] = [c[0] + px * cos - pz * sin, c[1] + px * sin + pz * cos]
    }
  }
  return next
}

/** What goes when a corner is taken away: it and the curves it ends, which leaves a straight side. */
export function cornerWithItsCurves(corner: number, { sides }: OutlineSides): number[] {
  return [
    corner,
    ...sides.flatMap(({ from, to, between }) => (from === corner || to === corner ? between : [])),
  ]
}
