import type { FenceNode, WallNode } from '../../schema'
import type { Point2D } from './wall-mitering'
import { getWallFaceOffsets } from './wall-offsets'

const CURVE_EPSILON = 1e-6
const DEFAULT_SAMPLE_SEGMENTS = 24
const CURVE_INTERSECTION_SEARCH_STEPS = 20
const CURVE_INTERSECTION_TOLERANCE = 1e-6

type WallCurveLike = Pick<WallNode | FenceNode, 'start' | 'end' | 'curveOffset'>

type CurveFrame = {
  point: Point2D
  tangent: Point2D
  normal: Point2D
}

type WallSurfaceMiterOverrides = {
  startLeft?: Point2D
  startRight?: Point2D
  endLeft?: Point2D
  endRight?: Point2D
}

const shapes = new WeakMap<object, { of: readonly unknown[]; made: Map<string, unknown> }>()

/**
 * What is worked out from a wall's shape alone, kept with the wall while it has that shape: each
 * step of a drag asks it of every wall on the storey. Callers leave it as it is.
 */
export function ofWallShape<T>(
  wall: WallCurveLike & { thickness?: number; justification?: WallNode['justification'] },
  key: string,
  make: () => T,
): T {
  const { start, end, curveOffset, thickness, justification } = wall
  const of = [start[0], start[1], end[0], end[1], curveOffset, thickness, justification]
  let kept = shapes.get(wall)
  if (!kept?.of.every((value, index) => value === of[index])) {
    kept = { of, made: new Map() }
    shapes.set(wall, kept)
  }
  if (!kept.made.has(key)) kept.made.set(key, make())
  return kept.made.get(key) as T
}

function clamp01(value: number) {
  return Math.max(0, Math.min(1, value))
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t
}

function distance(a: Point2D, b: Point2D) {
  return Math.hypot(b.x - a.x, b.y - a.y)
}

export function getWallStartPoint(wall: WallCurveLike): Point2D {
  return { x: wall.start[0], y: wall.start[1] }
}

export function getWallEndPoint(wall: WallCurveLike): Point2D {
  return { x: wall.end[0], y: wall.end[1] }
}

export function getWallChordLength(wall: WallCurveLike) {
  return distance(getWallStartPoint(wall), getWallEndPoint(wall))
}

export function getMaxWallCurveOffset(wall: WallCurveLike) {
  return getWallChordLength(wall) / 2
}

export function getWallStraightSnapOffset(wall: WallCurveLike) {
  return Math.min(0.03, Math.max(0.005, getWallChordLength(wall) * 0.005))
}

function clampCurveOffset(wall: WallCurveLike, offset: number) {
  const maxOffset = getMaxWallCurveOffset(wall)
  if (!Number.isFinite(maxOffset) || maxOffset < CURVE_EPSILON) {
    return 0
  }

  return Math.max(-maxOffset, Math.min(maxOffset, offset))
}

export function normalizeWallCurveOffset(wall: WallCurveLike, offset: number) {
  const clamped = clampCurveOffset(wall, offset)
  return Math.abs(clamped) <= getWallStraightSnapOffset(wall) ? 0 : clamped
}

export function getClampedWallCurveOffset(wall: WallCurveLike) {
  const value = wall.curveOffset ?? 0
  const normalized = normalizeWallCurveOffset(wall, value)
  return Math.abs(normalized) > CURVE_EPSILON ? normalized : 0
}

export function isCurvedWall(wall: WallCurveLike) {
  return Math.abs(getClampedWallCurveOffset(wall)) > CURVE_EPSILON
}

export function getWallChordFrame(wall: WallCurveLike) {
  const start = getWallStartPoint(wall)
  const end = getWallEndPoint(wall)
  const dx = end.x - start.x
  const dy = end.y - start.y
  const length = Math.hypot(dx, dy)

  if (length < CURVE_EPSILON) {
    return {
      start,
      end,
      midpoint: start,
      tangent: { x: 1, y: 0 },
      normal: { x: 0, y: 1 },
      length: 0,
    }
  }

  return {
    start,
    end,
    midpoint: {
      x: (start.x + end.x) / 2,
      y: (start.y + end.y) / 2,
    },
    tangent: { x: dx / length, y: dy / length },
    normal: { x: -dy / length, y: dx / length },
    length,
  }
}

export function getWallArcData(wall: WallCurveLike) {
  const chord = getWallChordFrame(wall)
  const sagitta = getClampedWallCurveOffset(wall)

  if (Math.abs(sagitta) <= CURVE_EPSILON || chord.length < CURVE_EPSILON) {
    return null
  }

  const absSagitta = Math.abs(sagitta)
  const radius = (chord.length * chord.length) / (8 * absSagitta) + absSagitta / 2
  const centerOffset = radius - absSagitta
  const direction = Math.sign(sagitta) || 1
  const center = {
    x: chord.midpoint.x + chord.normal.x * centerOffset * direction,
    y: chord.midpoint.y + chord.normal.y * centerOffset * direction,
  }
  const startAngle = Math.atan2(chord.start.y - center.y, chord.start.x - center.x)
  const endAngle = Math.atan2(chord.end.y - center.y, chord.end.x - center.x)

  let delta = endAngle - startAngle
  if (direction > 0) {
    while (delta <= 0) delta += Math.PI * 2
  } else {
    while (delta >= 0) delta -= Math.PI * 2
  }

  return { center, radius, startAngle, delta, direction }
}

export function getWallCurveFrameAt(wall: WallCurveLike, t: number): CurveFrame {
  const chord = getWallChordFrame(wall)
  if (!isCurvedWall(wall) || chord.length < CURVE_EPSILON) {
    return {
      point: {
        x: lerp(chord.start.x, chord.end.x, clamp01(t)),
        y: lerp(chord.start.y, chord.end.y, clamp01(t)),
      },
      tangent: chord.tangent,
      normal: chord.normal,
    }
  }

  const arc = getWallArcData(wall)
  if (!arc) {
    return {
      point: chord.midpoint,
      tangent: chord.tangent,
      normal: chord.normal,
    }
  }

  const angle = arc.startAngle + arc.delta * clamp01(t)
  const point = {
    x: arc.center.x + Math.cos(angle) * arc.radius,
    y: arc.center.y + Math.sin(angle) * arc.radius,
  }
  const tangent =
    arc.direction > 0
      ? { x: -Math.sin(angle), y: Math.cos(angle) }
      : { x: Math.sin(angle), y: -Math.cos(angle) }

  return {
    point,
    tangent,
    normal: {
      x: -tangent.y,
      y: tangent.x,
    },
  }
}

export function getWallMidpointHandlePoint(wall: WallCurveLike) {
  return getWallCurveFrameAt(wall, 0.5).point
}

export function sampleWallCenterline(wall: WallCurveLike, segments = DEFAULT_SAMPLE_SEGMENTS) {
  const count = Math.max(1, segments)
  return Array.from(
    { length: count + 1 },
    (_, index) => getWallCurveFrameAt(wall, index / count).point,
  )
}

/**
 * A wall's centreline as consecutive plan segments: its chord on a straight wall, the sampled
 * arc's parts on a curved one.
 */
export function getWallCenterlineSegments(
  wall: WallCurveLike,
  segments = DEFAULT_SAMPLE_SEGMENTS,
): [Point2D, Point2D][] {
  if (!isCurvedWall(wall)) return [[getWallStartPoint(wall), getWallEndPoint(wall)]]
  const points = sampleWallCenterline(wall, segments)
  return points.slice(1).flatMap((end, index): [Point2D, Point2D][] => {
    const start = points[index]
    return start ? [[start, end]] : []
  })
}

function segmentIntersectionPoint(a: Point2D, b: Point2D, c: Point2D, d: Point2D): Point2D | null {
  const abX = b.x - a.x
  const abY = b.y - a.y
  const cdX = d.x - c.x
  const cdY = d.y - c.y
  const denominator = abX * cdY - abY * cdX
  if (Math.abs(denominator) <= CURVE_INTERSECTION_TOLERANCE) return null

  const acX = c.x - a.x
  const acY = c.y - a.y
  const t = (acX * cdY - acY * cdX) / denominator
  const u = (acX * abY - acY * abX) / denominator
  if (
    t < -CURVE_INTERSECTION_TOLERANCE ||
    t > 1 + CURVE_INTERSECTION_TOLERANCE ||
    u < -CURVE_INTERSECTION_TOLERANCE ||
    u > 1 + CURVE_INTERSECTION_TOLERANCE
  ) {
    return null
  }

  return { x: a.x + t * abX, y: a.y + t * abY }
}

function pointMatchesEndpoint(point: Point2D, wall: WallCurveLike) {
  return [getWallStartPoint(wall), getWallEndPoint(wall)].some(
    (endpoint) => distance(point, endpoint) <= CURVE_INTERSECTION_TOLERANCE,
  )
}

function wallCurveIntersectsSibling(wall: WallNode, sibling: WallNode) {
  const wallPoints = sampleWallCenterline(wall)
  const siblingPoints = sampleWallCenterline(sibling)

  for (let wallIndex = 0; wallIndex < wallPoints.length - 1; wallIndex += 1) {
    const wallStart = wallPoints[wallIndex]!
    const wallEnd = wallPoints[wallIndex + 1]!
    for (let siblingIndex = 0; siblingIndex < siblingPoints.length - 1; siblingIndex += 1) {
      const siblingStart = siblingPoints[siblingIndex]!
      const siblingEnd = siblingPoints[siblingIndex + 1]!
      const intersection = segmentIntersectionPoint(wallStart, wallEnd, siblingStart, siblingEnd)
      if (!intersection) continue
      if (pointMatchesEndpoint(intersection, wall) && pointMatchesEndpoint(intersection, sibling)) {
        continue
      }
      return true
    }
  }

  return false
}

function wallCurveIntersectsSiblings(wall: WallNode, walls: readonly WallNode[]) {
  if (!isCurvedWall(wall)) return false
  return walls.some(
    (sibling) =>
      sibling.id !== wall.id &&
      sibling.parentId === wall.parentId &&
      wallCurveIntersectsSibling(wall, sibling),
  )
}

export function constrainWallCurveOffsetToAvoidIntersections(
  wall: WallNode,
  proposedOffset: number,
  walls: readonly WallNode[],
) {
  const currentOffset = normalizeWallCurveOffset(wall, wall.curveOffset ?? 0)
  const normalizedProposal = normalizeWallCurveOffset(wall, proposedOffset)
  const proposedWall = { ...wall, curveOffset: normalizedProposal }
  if (!wallCurveIntersectsSiblings(proposedWall, walls)) return normalizedProposal

  const currentWall = { ...wall, curveOffset: currentOffset }
  if (wallCurveIntersectsSiblings(currentWall, walls)) return currentOffset

  let safeOffset = currentOffset
  let blockedOffset = normalizedProposal
  for (let index = 0; index < CURVE_INTERSECTION_SEARCH_STEPS; index += 1) {
    const candidateOffset = (safeOffset + blockedOffset) / 2
    const candidateWall = { ...wall, curveOffset: candidateOffset }
    if (wallCurveIntersectsSiblings(candidateWall, walls)) blockedOffset = candidateOffset
    else safeOffset = candidateOffset
  }

  return normalizeWallCurveOffset(wall, safeOffset)
}

export function getWallCurveLength(wall: WallCurveLike, segments = DEFAULT_SAMPLE_SEGMENTS) {
  if (!isCurvedWall(wall)) return getWallChordLength(wall)
  const points = sampleWallCenterline(wall, segments)
  let totalLength = 0

  for (let index = 1; index < points.length; index += 1) {
    totalLength += distance(points[index - 1]!, points[index]!)
  }

  return totalLength
}

function chordFractionAtParam(wall: WallCurveLike, u: number) {
  const chord = getWallChordFrame(wall)
  const { point } = getWallCurveFrameAt(wall, u)
  const dx = chord.end.x - chord.start.x
  const dy = chord.end.y - chord.start.y
  return clamp01(
    ((point.x - chord.start.x) * dx + (point.y - chord.start.y) * dy) / chord.length ** 2,
  )
}

/**
 * Where arc-length `station` (m along the centreline, the frame openings are placed in) projects
 * onto the chord, as a fraction of it: the frame the wall body is extruded and its top sloped in.
 */
export function getWallChordFractionAt(wall: WallCurveLike, station: number): number {
  const chord = getWallChordLength(wall)
  if (chord < CURVE_EPSILON) return 0
  if (!isCurvedWall(wall)) return clamp01(station / chord)
  return chordFractionAtParam(wall, station / getWallCurveLength(wall))
}

/**
 * The arc-length station that projects onto chord `fraction`: the inverse of
 * {@link getWallChordFractionAt}. A wall arc is at most a semicircle, so the projection only grows.
 */
export function getWallStationAtChordFraction(wall: WallCurveLike, fraction: number): number {
  const chord = getWallChordLength(wall)
  if (!isCurvedWall(wall) || chord < CURVE_EPSILON) return clamp01(fraction) * chord
  let lo = 0
  let hi = 1
  for (let step = 0; step < 40; step += 1) {
    const mid = (lo + hi) / 2
    if (chordFractionAtParam(wall, mid) < fraction) lo = mid
    else hi = mid
  }
  return ((lo + hi) / 2) * getWallCurveLength(wall)
}

export function getWallSurfacePolygon(
  wall: Pick<WallNode | FenceNode, 'start' | 'end' | 'curveOffset' | 'thickness'> &
    Pick<WallNode, 'justification'>,
  segments = DEFAULT_SAMPLE_SEGMENTS,
  miterOverrides?: WallSurfaceMiterOverrides,
) {
  const count = Math.max(1, segments)
  const faces = ofWallShape(wall, `faces ${count}`, () => {
    const { a, b } = getWallFaceOffsets(wall)
    const frames = Array.from({ length: count + 1 }, (_, i) => getWallCurveFrameAt(wall, i / count))
    const beside = (by: number) =>
      frames.map(({ point, normal }) => ({
        x: point.x + normal.x * by,
        y: point.y + normal.y * by,
      }))
    return { left: beside(a), right: beside(b) }
  })
  const [left, right] = [[...faces.left], [...faces.right]]
  left[0] = miterOverrides?.startLeft ?? left[0]!
  right[0] = miterOverrides?.startRight ?? right[0]!
  left[count] = miterOverrides?.endLeft ?? left[count]!
  right[count] = miterOverrides?.endRight ?? right[count]!

  return [...right, ...left.reverse()]
}

export function getWallCurveStationAtPoint(
  wall: WallCurveLike,
  point: readonly [number, number],
): number {
  const arc = getWallArcData(wall)
  if (!arc) {
    const chord = getWallChordFrame(wall)
    return clamp01(
      ((point[0] - chord.start.x) * chord.tangent.x +
        (point[1] - chord.start.y) * chord.tangent.y) /
        chord.length,
    )
  }
  const turn = Math.PI * 2
  const length = Math.abs(arc.delta)
  let angle =
    (Math.atan2(point[1] - arc.center.y, point[0] - arc.center.x) - arc.startAngle) * arc.direction
  angle = ((angle % turn) + turn) % turn
  // Off the wall the nearer end counts: rounding can put the start itself just before the start.
  if (angle > (length + turn) / 2) angle -= turn
  return clamp01(angle / length)
}
