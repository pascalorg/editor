// Pure geometry for "magnetic" wall-draft snapping — no store / viewer / React
// deps, so it's unit-testable in isolation. Coordinates are XZ plan points
// (building-local meters). `wall-drafting.ts` layers grid/angle snapping and
// scene access on top of these primitives.

import {
  getWallCurveFrameAt,
  getWallCurveStationAtPoint,
  getWallFaceOffsets,
  isCurvedWall,
  TUNING,
  type WallNode,
} from '@pascal-app/core'

export type WallPlanPoint = [number, number]

/** Which kind of existing-geometry snap produced a drafted point. */
export type WallDraftSnapKind = 'endpoint' | 'midpoint' | 'intersection' | 'wall'

/** A line to catch: straight, one arc, or through `points` where it bends freely. */
export type SnapLine = WallNode & { points?: readonly WallPlanPoint[] }
const isBent = (line: SnapLine) => !!line.points || isCurvedWall(line)

export type WallSnapRadii = Partial<Record<WallDraftSnapKind, number>>

export type WallDraftSnapResult = {
  point: WallPlanPoint
  /**
   * Set when `point` locked onto existing wall geometry (a corner, midpoint,
   * crossing, or wall body) rather than a plain grid/angle position. This is
   * the "magnetic" snap the beacon visualises; `null` for grid/angle-only.
   */
  snap: WallDraftSnapKind | null
  /**
   * Walls whose geometry produced the snap. Kept separate from `snap` so a
   * caller can use geometry for XZ alignment while independently deciding
   * whether the target is allowed to transfer its construction plane.
   */
  targetWallIds: string[]
}

export function distanceSquared(a: WallPlanPoint, b: WallPlanPoint): number {
  const dx = a[0] - b[0]
  const dz = a[1] - b[1]
  return dx * dx + dz * dz
}

export function projectPointOntoWall(
  point: WallPlanPoint,
  wall: Pick<WallNode, 'start' | 'end'>,
): WallPlanPoint | null {
  const [x1, z1] = wall.start
  const [x2, z2] = wall.end
  const dx = x2 - x1
  const dz = z2 - z1
  const lengthSquared = dx * dx + dz * dz
  if (lengthSquared < 1e-9) {
    return null
  }

  const t = ((point[0] - x1) * dx + (point[1] - z1) * dz) / lengthSquared
  if (t <= 0 || t >= 1) {
    return null
  }

  return [x1 + dx * t, z1 + dz * t]
}

/** The nearest point of a line's body, off its ends unless it bends. */
function nearestOnBody(point: WallPlanPoint, line: SnapLine): WallPlanPoint | null {
  if (line.points) {
    let best: WallPlanPoint | null = null
    for (let index = 1; index < line.points.length; index += 1) {
      const [start, end] = [line.points[index - 1]!, line.points[index]!]
      const at = projectPointOntoWall(point, { start, end }) ?? end
      if (!best || distanceSquared(point, at) < distanceSquared(point, best)) best = at
    }
    return best
  }
  if (!isCurvedWall(line)) return projectPointOntoWall(point, line)
  const { x, y } = getWallCurveFrameAt(line, getWallCurveStationAtPoint(line, point)).point
  return [x, y]
}

export function findWallSnapTarget(
  point: WallPlanPoint,
  walls: readonly SnapLine[],
  options?: { ignoreWallIds?: string[]; radius?: number },
): WallPlanPoint | null {
  const ignoreWallIds = new Set(options?.ignoreWallIds ?? [])
  const radiusSquared = (options?.radius ?? TUNING.wall.join) ** 2
  let bestTarget: WallPlanPoint | null = null
  let bestDistanceSquared = Number.POSITIVE_INFINITY

  for (const wall of walls) {
    if (ignoreWallIds.has(wall.id)) {
      continue
    }

    const candidates = [wall.start, wall.end, nearestOnBody(point, wall)]
    for (const candidate of candidates) {
      if (!candidate) {
        continue
      }

      const candidateDistanceSquared = distanceSquared(point, candidate)
      if (
        candidateDistanceSquared > radiusSquared ||
        candidateDistanceSquared >= bestDistanceSquared
      ) {
        continue
      }

      bestTarget = candidate
      bestDistanceSquared = candidateDistanceSquared
    }
  }

  return bestTarget
}

// A drafted segment closer than this to a wall's direction (sine of the angle
// between them) runs alongside it: the wall topology stacks such walls rather
// than T-joining them, so the body snap leaves them alone. Two walls meeting
// closer than this aren't a corner either.
const WALL_BODY_SNAP_MIN_SINE = 0.5

/** A straight wall's reference line as a frame, with the faces its body spans. */
type WallBodyFrame = {
  wall: WallNode
  length: number
  ux: number
  uz: number
  faces: { a: number; b: number }
  /** Offset along the wall's left normal, the side its face offsets are measured on. */
  across: (q: WallPlanPoint) => number
  /** Station along the reference line from `start`. */
  along: (q: WallPlanPoint) => number
}

function wallBodyFrame(wall: SnapLine): WallBodyFrame | null {
  if (isBent(wall)) return null
  const [x1, z1] = wall.start
  const length = Math.hypot(wall.end[0] - x1, wall.end[1] - z1)
  if (length < 1e-9) return null
  const ux = (wall.end[0] - x1) / length
  const uz = (wall.end[1] - z1) / length
  return {
    wall,
    length,
    ux,
    uz,
    faces: getWallFaceOffsets(wall),
    across: (q) => (q[1] - z1) * ux - (q[0] - x1) * uz,
    along: (q) => (q[0] - x1) * ux + (q[1] - z1) * uz,
  }
}

/**
 * The corner a join at `target` on `host`'s reference line falls into: where
 * `host` meets another straight wall, at an L or a T, with `target` inside that
 * wall's drawn body. A T-join there would split `host` into a stub buried in
 * the corner block, so the end joins the junction instead. A shared end comes
 * back exactly; walls meeting at a shallow angle aren't a corner.
 */
function cornerJunctionAt(
  target: WallPlanPoint,
  host: WallBodyFrame,
  frames: WallBodyFrame[],
): WallPlanPoint | null {
  for (const other of frames) {
    if (other === host) continue
    if (Math.abs(host.ux * other.uz - host.uz * other.ux) < WALL_BODY_SNAP_MIN_SINE) continue
    const offset = other.across(target)
    if (offset < other.faces.b || offset > other.faces.a) continue
    const ends = [host.wall.start, host.wall.end, other.wall.start, other.wall.end]
    const crossing = segmentIntersection(ends[0]!, ends[1]!, ends[2]!, ends[3]!)
    if (!crossing) continue
    const sharedEnd = ends.find((end) => distanceSquared(end, crossing) <= 1e-12)
    return sharedEnd ? [sharedEnd[0], sharedEnd[1]] : crossing
  }
  return null
}

/**
 * Where a drawn wall end joins a wall it is aimed into: the point on a straight
 * wall's reference line (`start` → `end`, the line the wall topology T-joins a
 * partition end on, whatever the wall's justification) for an end inside that
 * wall's drawn body or within `margin` of either face.
 *
 * `point` is the raw cursor and `placed` its grid / angle placement; either one
 * inside a body captures, so the grid can't leave an end a fraction short of a
 * face. Given the drafted segment's `start`, the end slides along start →
 * `placed` onto the line, so a square or angle-locked segment keeps its
 * direction, and a wall the segment runs alongside (or starts on) is skipped.
 * Without a start the end drops square onto the line, keeping its position
 * along the wall. A join that lands inside a corner block, where the wall
 * meets another at an L or a T, takes the junction itself (`cornerJunctionAt`).
 * Curved walls are left to the edge snap (`findWallSnapTarget`).
 */
export function findWallBodySnapTarget(
  point: WallPlanPoint,
  walls: readonly SnapLine[],
  options?: {
    ignoreWallIds?: string[]
    placed?: WallPlanPoint
    start?: WallPlanPoint
    margin?: number
  },
): WallPlanPoint | null {
  const ignored = new Set(options?.ignoreWallIds ?? [])
  const placed = options?.placed ?? point
  const start = options?.start
  const margin = options?.margin ?? TUNING.wall.touch
  const frames = walls.flatMap((wall) => {
    const frame = ignored.has(wall.id) ? null : wallBodyFrame(wall)
    return frame ? [frame] : []
  })
  let best: WallPlanPoint | null = null
  let bestOutside = Number.POSITIVE_INFINITY

  for (const frame of frames) {
    const { length, ux, uz, faces, across, along } = frame
    const [x1, z1] = frame.wall.start
    const onWall = (q: WallPlanPoint) => along(q) > 0 && along(q) < length
    const outsideBody = (q: WallPlanPoint) =>
      onWall(q) ? Math.max(0, faces.b - across(q), across(q) - faces.a) : Number.POSITIVE_INFINITY
    const outside = Math.min(outsideBody(point), outsideBody(placed))
    if (outside > margin || outside >= bestOutside) continue

    let target: WallPlanPoint | null
    if (Math.abs(across(point)) <= 1e-9 && onWall(point)) {
      // Already on the line: a joined end snapped again (the plan view hands
      // the 3D tool its resolved point) stays put.
      target = [point[0], point[1]]
    } else if (start) {
      const dx = placed[0] - start[0]
      const dz = placed[1] - start[1]
      const run = Math.hypot(dx, dz)
      if (run < 1e-9 || Math.abs(dx * uz - dz * ux) / run < WALL_BODY_SNAP_MIN_SINE) continue
      const startAcross = across(start)
      const t = startAcross / (startAcross - across(placed))
      if (!(t > 1e-6)) continue
      target = [start[0] + dx * t, start[1] + dz * t]
      if (!onWall(target)) continue
    } else {
      const station = along(placed)
      if (!(station > 0 && station < length)) continue
      target = [x1 + ux * station, z1 + uz * station]
    }
    best = cornerJunctionAt(target, frame, frames) ?? target
    bestOutside = outside
  }

  return best
}

/**
 * Wall ids that contain an already-resolved snap point.
 *
 * This is provenance, not another snap pass: the tolerance only absorbs float
 * drift around a point the snap pipeline already chose.
 */
export function wallIdsAtSnapPoint(
  point: WallPlanPoint,
  walls: readonly SnapLine[],
  ignoreWallIds?: string[],
  tolerance = 1e-6,
): string[] {
  const ignored = new Set(ignoreWallIds ?? [])
  const toleranceSquared = tolerance * tolerance
  const ids: string[] = []

  for (const wall of walls) {
    if (ignored.has(wall.id)) continue
    if (
      distanceSquared(point, wall.start) <= toleranceSquared ||
      distanceSquared(point, wall.end) <= toleranceSquared
    ) {
      ids.push(wall.id)
      continue
    }

    const nearest = nearestOnBody(point, wall)
    if (nearest && distanceSquared(point, nearest) <= toleranceSquared) ids.push(wall.id)
  }

  return ids
}

/**
 * Endpoint-only snap from the *raw* cursor (no grid pre-snap), with a
 * generous radius. Use this before `findWallSnapTarget` so the strong
 * "attach to an existing wall corner" intent isn't accidentally pushed
 * out of range by an interim grid snap that moved the cursor away from
 * the endpoint.
 */
export function findWallEndpointFromRaw(
  point: WallPlanPoint,
  walls: readonly SnapLine[],
  ignoreWallIds?: string[],
  radius = TUNING.wall.corner,
): WallPlanPoint | null {
  const ignored = new Set(ignoreWallIds ?? [])
  const radiusSquared = radius ** 2
  let best: WallPlanPoint | null = null
  let bestDistSq = Number.POSITIVE_INFINITY

  for (const wall of walls) {
    if (ignored.has(wall.id)) continue
    for (const corner of [wall.start, wall.end] as WallPlanPoint[]) {
      const d = distanceSquared(point, corner)
      if (d <= radiusSquared && d < bestDistSq) {
        best = corner
        bestDistSq = d
      }
    }
  }
  return best
}

/** Midpoint of a wall — curve midpoint for curved walls, segment midpoint otherwise. */
function wallMidpoint(wall: SnapLine): WallPlanPoint {
  if (wall.points) return wall.points[wall.points.length >> 1]!
  if (isCurvedWall(wall)) {
    const frame = getWallCurveFrameAt(wall, 0.5)
    return [frame.point.x, frame.point.y]
  }
  return [(wall.start[0] + wall.end[0]) / 2, (wall.start[1] + wall.end[1]) / 2]
}

/** Nearest wall midpoint to the raw cursor, within `TUNING.wall.middle`. */
export function findWallMidpointFromRaw(
  point: WallPlanPoint,
  walls: readonly SnapLine[],
  ignoreWallIds?: string[],
  radius = TUNING.wall.middle,
): WallPlanPoint | null {
  const ignored = new Set(ignoreWallIds ?? [])
  const radiusSquared = radius ** 2
  let best: WallPlanPoint | null = null
  let bestDistSq = Number.POSITIVE_INFINITY

  for (const wall of walls) {
    if (ignored.has(wall.id)) continue
    const mid = wallMidpoint(wall)
    const d = distanceSquared(point, mid)
    if (d <= radiusSquared && d < bestDistSq) {
      best = mid
      bestDistSq = d
    }
  }
  return best
}

/** Crossing point of two straight segments, or null if they don't intersect within both. */
function segmentIntersection(
  a1: WallPlanPoint,
  a2: WallPlanPoint,
  b1: WallPlanPoint,
  b2: WallPlanPoint,
): WallPlanPoint | null {
  const rx = a2[0] - a1[0]
  const rz = a2[1] - a1[1]
  const sx = b2[0] - b1[0]
  const sz = b2[1] - b1[1]
  const denom = rx * sz - rz * sx
  if (Math.abs(denom) < 1e-9) return null // parallel / collinear

  const qpx = b1[0] - a1[0]
  const qpz = b1[1] - a1[1]
  const t = (qpx * sz - qpz * sx) / denom
  const u = (qpx * rz - qpz * rx) / denom
  if (t < 0 || t > 1 || u < 0 || u > 1) return null

  return [a1[0] + t * rx, a1[1] + t * rz]
}

/**
 * Nearest point where two existing straight walls cross, within
 * `TUNING.wall.crossing`. Curved walls are skipped.
 */
export function findWallIntersectionFromRaw(
  point: WallPlanPoint,
  walls: readonly SnapLine[],
  ignoreWallIds?: string[],
  radius = TUNING.wall.crossing,
): WallPlanPoint | null {
  const ignored = new Set(ignoreWallIds ?? [])
  const radiusSquared = radius ** 2
  // Two lines can only cross here if both pass here.
  const straight = walls.filter((wall) => {
    if (ignored.has(wall.id) || isBent(wall)) return false
    const nearest = projectPointOntoWall(point, wall)
    return [wall.start, wall.end, nearest].some(
      (at) => at && distanceSquared(point, at) <= radiusSquared,
    )
  })
  let best: WallPlanPoint | null = null
  let bestDistSq = Number.POSITIVE_INFINITY

  for (let i = 0; i < straight.length; i += 1) {
    for (let j = i + 1; j < straight.length; j += 1) {
      const crossing = segmentIntersection(
        straight[i]!.start,
        straight[i]!.end,
        straight[j]!.start,
        straight[j]!.end,
      )
      if (!crossing) continue
      const d = distanceSquared(point, crossing)
      if (d <= radiusSquared && d < bestDistSq) {
        best = crossing
        bestDistSq = d
      }
    }
  }
  return best
}

/** Pick the candidate nearest to `point`, ignoring nulls. */
function nearestCandidate(
  point: WallPlanPoint,
  candidates: Array<WallDraftSnapResult | null | false>,
): WallDraftSnapResult | null {
  let best: WallDraftSnapResult | null = null
  let bestDistSq = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    if (!candidate) continue
    const d = distanceSquared(point, candidate.point)
    if (d < bestDistSq) {
      best = candidate
      bestDistSq = d
    }
  }
  return best
}

// Tolerance for "the committed endpoint actually lies on existing wall
// geometry". Commit-time resolution (corner join, connect snap, split) puts
// the endpoint exactly on the geometry, so this only needs to absorb float
// drift — it is NOT a snap radius.
export const WALL_CHAIN_JOIN_TOLERANCE = 1e-3

/**
 * True when a committed chain segment's resolved `end` lies on wall geometry
 * (an endpoint, or a straight wall's interior) of a wall outside the current
 * draft chain. The wall tools stop chaining there: a segment that tees into
 * the existing network is a termination — continuing would draft the next
 * segment on top of existing walls. `chainWallIds` excludes the chain's own
 * segments (including the just-committed one) so edge/midpoint snaps onto a
 * previous own segment don't read as a join. Curved wall interiors are
 * skipped (their endpoints still count) — resolving an end onto a curve body
 * is rare and continuing there matches the previous behaviour.
 */
export function chainEndJoinsExistingWall(
  end: WallPlanPoint,
  walls: readonly SnapLine[],
  chainWallIds: string[],
  tolerance = WALL_CHAIN_JOIN_TOLERANCE,
): boolean {
  const ignored = new Set(chainWallIds)
  const toleranceSquared = tolerance * tolerance

  for (const wall of walls) {
    if (ignored.has(wall.id)) continue

    if (
      distanceSquared(end, wall.start) <= toleranceSquared ||
      distanceSquared(end, wall.end) <= toleranceSquared
    ) {
      return true
    }

    if (isCurvedWall(wall)) continue

    const projected = projectPointOntoWall(end, wall)
    if (projected && distanceSquared(end, projected) <= toleranceSquared) {
      return true
    }
  }

  return false
}

/**
 * Discrete "special point" snap from the raw cursor, in priority order:
 *   1. corners (endpoints) — strongest intent, largest radius
 *   2. midpoints / crossings — next tier; the nearer of the two wins
 * A corner within range always wins over a midpoint/crossing. Returns null
 * when no special point is in range (caller falls back to grid/edge snap).
 */
export function findWallSpecialPointSnap(
  point: WallPlanPoint,
  walls: readonly SnapLine[],
  ignoreWallIds?: string[],
  radii?: WallSnapRadii,
): WallDraftSnapResult | null {
  const endpoint = findWallEndpointFromRaw(point, walls, ignoreWallIds, radii?.endpoint)
  if (endpoint) {
    return {
      point: endpoint,
      snap: 'endpoint',
      targetWallIds: wallIdsAtSnapPoint(endpoint, walls, ignoreWallIds),
    }
  }

  const midpoint = findWallMidpointFromRaw(point, walls, ignoreWallIds, radii?.midpoint)
  const intersection = findWallIntersectionFromRaw(point, walls, ignoreWallIds, radii?.intersection)
  return nearestCandidate(point, [
    midpoint && {
      point: midpoint,
      snap: 'midpoint',
      targetWallIds: wallIdsAtSnapPoint(midpoint, walls, ignoreWallIds),
    },
    intersection && {
      point: intersection,
      snap: 'intersection',
      targetWallIds: wallIdsAtSnapPoint(intersection, walls, ignoreWallIds),
    },
  ])
}
