import type { FenceNode } from '../../schema'
import type { Point2D } from '../wall/wall-mitering'

/**
 * Pure 2D spline sampling for fences whose centerline is defined by a `path`
 * of control points (the "flying path" curved fence).
 *
 * Each control point carries an OUT-handle offset vector. When the user has
 * not adjusted it, the handle defaults to a distance-aware Catmull-Rom-style
 * tangent: direction comes from neighbouring points, while length is capped by
 * the shorter adjacent span. When the user drags a tangent handle (stored in
 * `tangents[i]`), that point's handle becomes the stored vector and the IN
 * handle is its mirror, so the curve stays smooth (C1) through the point but
 * bends to taste. Each span is then a cubic Bézier between consecutive points
 * using their handles.
 *
 * Lives in `@pascal-app/core` and imports NO Three.js — the same `CurveFrame`
 * shape that `wall-curve.ts` returns (point / tangent / normal) is produced
 * here so the spline branch is a drop-in for the arc branch in every consumer.
 */

const EPSILON = 1e-6
const DEFAULT_SEGMENTS_PER_SPAN = 32
const TWO_POINT_CURVE_SAGITTA_RATIO = 0.18
const TWO_POINT_CURVE_MIN_SAGITTA = 0.18
const TWO_POINT_CURVE_MAX_SAGITTA = 1.2

type FenceSplineLike = Pick<FenceNode, 'path'>
type TangentList = ReadonlyArray<readonly [number, number] | null> | undefined
export type FenceSpanMode = 'straight' | 'curve'
type SpanModes = ReadonlyArray<FenceSpanMode> | undefined

export function getFenceSpanMode(
  path: ReadonlyArray<readonly [number, number]>,
  tangents: TangentList,
  spanModes: SpanModes,
  index: number,
): FenceSpanMode {
  return (
    spanModes?.[index] ?? (path.length === 2 && !hasAnyTangent(tangents) ? 'straight' : 'curve')
  )
}

export function isSplineFence(fence: FenceSplineLike): boolean {
  return Array.isArray(fence.path) && fence.path.length >= 2
}

type CurveFrame = {
  point: Point2D
  tangent: Point2D
  normal: Point2D
}

function toPoints(path: ReadonlyArray<readonly [number, number]>): Point2D[] {
  return path.map(([x, y]) => ({ x, y }))
}

function distance(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y)
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/**
 * OUT-handle offset vector for control point `index` — the stored tangent if
 * the user has adjusted it, otherwise the automatic distance-aware tangent
 * (endpoints duplicate the neighbour so the ends stay tangent to their single
 * span). The IN handle is the negation of this.
 *
 * Exported so the editing UI can draw the tangent line / handle dots at the
 * right place even before the user has dragged them.
 */
export function getFenceControlHandle(
  path: ReadonlyArray<readonly [number, number]>,
  tangents: TangentList,
  index: number,
): Point2D {
  const stored = tangents?.[index]
  if (stored) {
    return { x: stored[0], y: stored[1] }
  }
  const prev = path[index - 1] ?? path[index]!
  const next = path[index + 1] ?? path[index]!
  const prevDistance = distance(
    { x: path[index]![0], y: path[index]![1] },
    {
      x: prev[0],
      y: prev[1],
    },
  )
  const nextDistance = distance(
    { x: path[index]![0], y: path[index]![1] },
    {
      x: next[0],
      y: next[1],
    },
  )
  const handleLength = Math.min(prevDistance || nextDistance, nextDistance || prevDistance) / 3
  const vx = next[0] - prev[0]
  const vy = next[1] - prev[1]
  const len = Math.hypot(vx, vy)
  if (len < EPSILON || handleLength < EPSILON) {
    return { x: 0, y: 0 }
  }

  return {
    x: (vx / len) * handleLength,
    y: (vy / len) * handleLength,
  }
}

export function getTwoPointFenceCurveTangents(
  path: ReadonlyArray<readonly [number, number]>,
): Array<[number, number] | null> | undefined {
  if (path.length !== 2) return undefined
  const start = path[0]!
  const end = path[1]!
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const chordLength = Math.hypot(dx, dy)
  if (chordLength < EPSILON) return undefined

  const tangentX = dx / 3
  const tangentY = dy / 3
  const normalX = -dy / chordLength
  const normalY = dx / chordLength
  const sagitta = clamp(
    chordLength * TWO_POINT_CURVE_SAGITTA_RATIO,
    TWO_POINT_CURVE_MIN_SAGITTA,
    TWO_POINT_CURVE_MAX_SAGITTA,
  )
  const bendX = normalX * sagitta * (4 / 3)
  const bendY = normalY * sagitta * (4 / 3)

  return [
    [tangentX + bendX, tangentY + bendY],
    [tangentX - bendX, tangentY - bendY],
  ]
}

function cubicBezier(p0: Point2D, p1: Point2D, p2: Point2D, p3: Point2D, u: number): Point2D {
  const mu = 1 - u
  const a = mu * mu * mu
  const b = 3 * mu * mu * u
  const c = 3 * mu * u * u
  const d = u * u * u
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  }
}

function hasAnyTangent(tangents: TangentList): boolean {
  return Array.isArray(tangents) && tangents.some((t) => t != null)
}

/**
 * Sample the spline centerline into a polyline. Control points are honored as
 * on-curve anchors; `segmentsPerSpan` controls smoothness between them.
 * Returns `(segmentsPerSpan * spanCount) + 1` points, first == path[0],
 * last == path[-1].
 */
export function sampleFenceSpline(
  path: ReadonlyArray<readonly [number, number]>,
  tangents?: TangentList,
  segmentsPerSpan = DEFAULT_SEGMENTS_PER_SPAN,
  spanModes?: SpanModes,
): Point2D[] {
  const pts = toPoints(path)
  if (pts.length === 0) return []
  if (pts.length === 1) return [pts[0]!]
  // Two points with no adjusted tangents is a straight segment.
  if (pts.length === 2 && getFenceSpanMode(path, tangents, spanModes, 0) === 'straight')
    return [pts[0]!, pts[1]!]

  const steps = Math.max(1, Math.floor(segmentsPerSpan))
  const result: Point2D[] = [pts[0]!]

  for (let i = 0; i < pts.length - 1; i += 1) {
    const p1 = pts[i]!
    const p2 = pts[i + 1]!
    if (getFenceSpanMode(path, tangents, spanModes, i) === 'straight') {
      result.push(p2)
      continue
    }
    const outHandle = getFenceControlHandle(path, tangents, i)
    const nextHandle = getFenceControlHandle(path, tangents, i + 1)
    // Bézier controls: leave p1 along its OUT handle, arrive at p2 along its
    // IN handle (= negated OUT handle).
    const c1: Point2D = { x: p1.x + outHandle.x, y: p1.y + outHandle.y }
    const c2: Point2D = { x: p2.x - nextHandle.x, y: p2.y - nextHandle.y }

    for (let s = 1; s <= steps; s += 1) {
      result.push(cubicBezier(p1, c1, c2, p2, s / steps))
    }
  }

  return result
}

/** A sampled centerline, with how far along it each of its points is. */
type Sampled = { of: readonly unknown[]; points: Point2D[]; along: number[] }
let sampled: Sampled | null = null

/**
 * The centerline last asked for, kept: a fence asks for hundreds of places along one curve. It is
 * told by its values, as a path being drawn may be changed in place.
 */
function sampledLine(
  path: ReadonlyArray<readonly [number, number]>,
  tangents: TangentList,
  segmentsPerSpan: number,
  spanModes: SpanModes,
): Sampled {
  const of: unknown[] = [segmentsPerSpan, path.length, tangents?.length, spanModes?.length]
  for (const point of path) of.push(point[0], point[1])
  for (const tangent of tangents ?? []) of.push(tangent?.[0], tangent?.[1])
  if (spanModes) of.push(...spanModes)
  if (sampled?.of.length === of.length && of.every((value, i) => value === sampled!.of[i]))
    return sampled
  const points = sampleFenceSpline(path, tangents, segmentsPerSpan, spanModes)
  const along = [0]
  for (let i = 1; i < points.length; i += 1)
    along.push(along[i - 1]! + distance(points[i - 1]!, points[i]!))
  sampled = { of, points, along }
  return sampled
}

function frameAlong({ points, along }: Sampled, t: number): CurveFrame {
  if (points.length === 0) {
    return {
      point: { x: 0, y: 0 },
      tangent: { x: 1, y: 0 },
      normal: { x: 0, y: 1 },
    }
  }
  if (points.length === 1) {
    return {
      point: { ...points[0]! },
      tangent: { x: 1, y: 0 },
      normal: { x: 0, y: 1 },
    }
  }

  const last = points.length - 2
  const targetDistance = clamp01(t) * along[last + 1]!
  // The first segment that ends at or beyond it.
  let lower = 0
  let beyond = last
  while (lower < beyond) {
    const middle = (lower + beyond) >> 1
    if (along[middle + 1]! < targetDistance) lower = middle + 1
    else beyond = middle
  }
  const traversed = along[lower]!
  const lengthOf = (index: number) => distance(points[index]!, points[index + 1]!)
  while (lower < last && lengthOf(lower) < EPSILON) lower += 1
  const upper = lower + 1
  const length = lengthOf(lower)
  const localU = length < EPSILON ? 0 : clamp01((targetDistance - traversed) / length)

  const a = points[lower]!
  const b = points[upper]!
  const point = {
    x: a.x + (b.x - a.x) * localU,
    y: a.y + (b.y - a.y) * localU,
  }

  const directionAt = (index: number): Point2D => {
    let before = index - 1
    let after = index + 1
    while (before >= 0 && distance(points[before]!, points[index]!) < EPSILON) before -= 1
    while (after < points.length && distance(points[after]!, points[index]!) < EPSILON) after += 1
    const current = points[index]!
    const previous = points[Math.max(0, before)]!
    const next = points[Math.min(points.length - 1, after)]!
    const incomingLength = distance(previous, current)
    const outgoingLength = distance(current, next)
    const dx =
      (current.x - previous.x) / Math.max(incomingLength, EPSILON) +
      (next.x - current.x) / Math.max(outgoingLength, EPSILON)
    const dy =
      (current.y - previous.y) / Math.max(incomingLength, EPSILON) +
      (next.y - current.y) / Math.max(outgoingLength, EPSILON)
    const length = Math.hypot(dx, dy)
    return length < EPSILON ? { x: 1, y: 0 } : { x: dx / length, y: dy / length }
  }
  const startDirection = directionAt(lower)
  const endDirection = directionAt(upper)
  const dx = startDirection.x * (1 - localU) + endDirection.x * localU
  const dy = startDirection.y * (1 - localU) + endDirection.y * localU
  const len = Math.hypot(dx, dy)
  const tangent = len < EPSILON ? startDirection : { x: dx / len, y: dy / len }

  return {
    point,
    tangent,
    normal: { x: -tangent.y, y: tangent.x },
  }
}

/**
 * Frame (point + tangent + normal) at parameter `t` in [0, 1] along the spline
 * centerline. Same return shape as `getWallCurveFrameAt` so it is a drop-in for
 * the arc branch. `t` measures a fraction of the sampled curve's length so
 * spacing stays consistent even when control points are unevenly distributed.
 */
export function getFenceSplineFrameAt(
  path: ReadonlyArray<readonly [number, number]>,
  t: number,
  tangents?: TangentList,
  segmentsPerSpan = DEFAULT_SEGMENTS_PER_SPAN,
  spanModes?: SpanModes,
): CurveFrame {
  return frameAlong(sampledLine(path, tangents, segmentsPerSpan, spanModes), t)
}

/** Total polyline length of the sampled spline centerline. */
export function getFenceSplineLength(
  path: ReadonlyArray<readonly [number, number]>,
  tangents?: TangentList,
  segmentsPerSpan = DEFAULT_SEGMENTS_PER_SPAN,
  spanModes?: SpanModes,
): number {
  return sampledLine(path, tangents, segmentsPerSpan, spanModes).along.at(-1)!
}
