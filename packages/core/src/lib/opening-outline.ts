import { canonicalOpeningRing } from './canonical-opening-ring'
import type { Ring } from './polygon-boolean'

type Point = readonly [number, number]

/** The smallest opening worth cutting, m². */
export const MIN_OPENING_AREA = 0.04
/** The smallest outline of anything else that is drawn or shaped by its points, m². */
export const MIN_OUTLINE_AREA = 0.0025
const EPSILON = 1e-9
/** Openings are stored to a tenth of a millimetre. */
const GRID = 10_000

function orientation(a: Point, b: Point, c: Point) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

function onSegment(a: Point, b: Point, p: Point) {
  return (
    Math.min(a[0], b[0]) - EPSILON <= p[0] &&
    p[0] <= Math.max(a[0], b[0]) + EPSILON &&
    Math.min(a[1], b[1]) - EPSILON <= p[1] &&
    p[1] <= Math.max(a[1], b[1]) + EPSILON
  )
}

/** Whether two segments touch or cross (end points included). */
export function segmentsTouch(a: Point, b: Point, c: Point, d: Point): boolean {
  const side = (from: Point, to: Point, point: Point) => {
    const value = orientation(from, to, point)
    return Math.abs(value) < EPSILON ? 0 : Math.sign(value)
  }
  const [o1, o2, o3, o4] = [side(a, b, c), side(a, b, d), side(c, d, a), side(c, d, b)]
  if (o1 * o2 < 0 && o3 * o4 < 0) return true
  return (
    (o1 === 0 && onSegment(a, b, c)) ||
    (o2 === 0 && onSegment(a, b, d)) ||
    (o3 === 0 && onSegment(c, d, a)) ||
    (o4 === 0 && onSegment(c, d, b))
  )
}

/** Whether a segment folds back along its neighbour (shared end, overlapping). */
export function segmentFoldsBack(shared: Point, previous: Point, next: Point): boolean {
  const dot =
    (previous[0] - shared[0]) * (next[0] - shared[0]) +
    (previous[1] - shared[1]) * (next[1] - shared[1])
  return Math.abs(orientation(shared, previous, next)) < EPSILON && dot > 0
}

/** Whether a closed outline crosses, touches or runs back on itself. */
export function outlineCrosses(ring: readonly Point[]): boolean {
  const count = ring.length
  for (let i = 0; i < count; i++) {
    const [a, b] = [ring[i]!, ring[(i + 1) % count]!]
    if (segmentFoldsBack(b, a, ring[(i + 2) % count]!)) return true
    for (let j = i + 2; j < count; j++)
      if ((j + 1) % count !== i && segmentsTouch(a, b, ring[j]!, ring[(j + 1) % count]!))
        return true
  }
  return false
}

export type OpeningOutlineProblem = 'crossing' | 'small'

/**
 * Why an outline makes no opening, or null when it does: the one rule for every way to give an
 * opening its shape. Corners that lie on one another count once.
 */
export const openingOutlineProblem = (polygon: readonly Point[], before?: readonly Point[]) =>
  polygonProblem(polygon, MIN_OPENING_AREA, before)

/** The same for any outline and its own least area. One too small already (`before`) may be made larger, not smaller. */
export function polygonProblem(
  polygon: readonly Point[],
  least: number,
  before?: readonly Point[],
): OpeningOutlineProblem | null {
  const ring = openingCorners(polygon)
  if (ring.length < 3) return 'small'
  if (outlineCrosses(ring)) return 'crossing'
  const area = areaOf(ring)
  if (area >= least || (before && area >= areaOf(openingCorners(before)) - EPSILON)) return null
  return 'small'
}

function areaOf(ring: readonly Point[]): number {
  const twice = ring.reduce((sum, [x, z], i) => {
    const next = ring[(i + 1) % ring.length]!
    return sum + x * next[1] - next[0] * z
  }, 0)
  return Math.abs(twice) / 2
}

/** An outline as an opening stores it. */
export const openingShape = (polygon: readonly Point[]): Ring =>
  canonicalOpeningRing(openingCorners(polygon))

/** The corners of an outline: one put on its neighbour is one with it. */
export function openingCorners(polygon: readonly Point[]): Ring {
  const ring = polygon.map(([x, z]): [number, number] => [
    Math.round(x * GRID) / GRID,
    Math.round(z * GRID) / GRID,
  ])
  return ring.filter(([x, z], i) => {
    const before = ring[(i + ring.length - 1) % ring.length]!
    return ring.length < 2 || x !== before[0] || z !== before[1]
  })
}
