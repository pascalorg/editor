import { floorConstructionLift, liftedManualSlab } from '../../lib/floor-construction-lift'
import { floorRoomFaces, roomPolygonKey } from '../../lib/floor-room-faces'
import { area, intersection, type MultiPolygon, union } from '../../lib/polygon-boolean'
import {
  getRenderableSlabPolygon,
  prepareSlabPolygonContext,
  scopeSlabPolygonContext,
  slabPolygonContextChanges,
} from '../../lib/slab-polygon'
import { levelBaseElevationAt } from '../../lib/terrain-support-query'
import { isImmutableNodeRecord, queryNodes, roomById, roomsOf } from '../../runtime/node-queries'
import { untracked } from '../../runtime/reader'
import { hasImmutableNodeBase } from '../../runtime/record-edits'
import type { AnyNode, SeparatorNode, SlabNode, WallNode, ZoneNode } from '../../schema'
import { getWallCurveFrameAt, isCurvedWall } from '../wall/wall-curve'
import { DEFAULT_WALL_HEIGHT, DEFAULT_WALL_THICKNESS } from '../wall/wall-footprint'
import {
  getWallFaceOffsets,
  type WallFaceOffsets,
  type WallJustification,
} from '../wall/wall-frame'
import { MIN_WALL_HEIGHT, wallFollowsStorey } from '../wall/wall-top'
import {
  getSlabMaxElevation,
  getSlabSlopePlane,
  hasSlabSlope,
  sampleSlabSlopePlane,
} from './slab-slope'

export type SlabElevationClamp = {
  elevation: number
  clamped: boolean
}

/**
 * Clamp-never-ask upper bound for a slab's elevation. A plane-bound wall
 * (no stored `height`, or height equal to the authored storey) keeps its
 * top at the storey plane, so a slab that
 * rises past `storeyHeight - MIN_WALL_HEIGHT` while electing as that
 * wall's base would squeeze the wall body below its minimum (and at the
 * plane, to nothing). Walls with other explicit heights don't constrain —
 * their body height stays fixed above the elected base. Negative proposals (the
 * drag-through-zero path that commits the `recessed` intent) pass
 * through untouched: this is a purely numeric upper bound.
 *
 * The election runs against `levelSlabs` with `proposedElevation`
 * substituted into `slab`, so a slab that would only WIN the election at
 * the proposed elevation still clamps, and a slab out-elected by a
 * sibling doesn't. Pure.
 */
export function clampSlabElevationForWalls(
  proposedElevation: number,
  slab: SlabNode,
  levelWalls: WallNode[],
  levelSlabs: readonly SlabNode[],
  storeyHeight: number,
  nodes?: Readonly<Record<string, AnyNode>>,
): SlabElevationClamp {
  const rise = getSlabSlopePlane(slab).rise
  const flatBound = storeyHeight - MIN_WALL_HEIGHT
  if (slab.polygon.length < 3) return { elevation: proposedElevation, clamped: false }
  const hasBasePlate = Boolean(
    nodes && (slab.plateRole === 'base' || levelSlabs.some((s) => s.plateRole === 'base')),
  )
  const constructionLift =
    hasBasePlate && nodes ? liftedManualSlab(nodes, { ...slab, elevation: 0 }).elevation : 0
  if (proposedElevation + constructionLift <= flatBound - rise) {
    return { elevation: proposedElevation, clamped: false }
  }

  // Probed below the storey plane: a wall electing the slab there elects it at
  // any height above, whereas a slab past the storey plane reads as resting on
  // the wall — the state this clamp exists to prevent. Capping against
  // `storeyHeight - MIN_WALL_HEIGHT / 2 - constructionLift` (instead of
  // subtracting `rise`) keeps steep sloped slabs from dropping below flat
  // sibling slabs during the probe.
  const probed = Math.min(proposedElevation, storeyHeight - MIN_WALL_HEIGHT / 2 - constructionLift)
  const substituted = levelSlabs.some((candidate) => candidate.id === slab.id)
    ? levelSlabs.map((candidate) =>
        candidate.id === slab.id ? { ...slab, elevation: probed } : candidate,
      )
    : [...levelSlabs, { ...slab, elevation: probed }]
  const effectiveProbed = probed + constructionLift

  let tightestBound = Number.POSITIVE_INFINITY
  for (const wall of levelWalls) {
    if (!wallFollowsStorey(wall, storeyHeight)) continue
    const wallLike: WallOverlapInput = {
      start: wall.start,
      end: wall.end,
      curveOffset: wall.curveOffset,
      thickness: wall.thickness,
      justification: wall.justification,
    }
    // Cheap pre-filter: a wall that never reaches the slab's footprint
    // can't elect it, whatever the election says about sibling slabs.
    if (!wallOverlapsPolygon(wallLike, slab.polygon)) continue
    const support = computeWallSlabSupport(
      wallLike,
      substituted,
      levelWalls,
      undefined,
      undefined,
      0,
      nodes,
      undefined,
      undefined,
      slab.id,
    )
    const carriedMax =
      support.carriedMaxBySlab && Object.hasOwn(support.carriedMaxBySlab, slab.id)
        ? support.carriedMaxBySlab[slab.id]
        : undefined
    if (
      carriedMax !== undefined ||
      support.electedSlabId === slab.id ||
      Math.abs(support.elevation - effectiveProbed) <= WALL_SLAB_ELEVATION_POOL_EPSILON
    ) {
      // Track the highest segment endpoint carried by the edited slab on this wall
      // (even if a flat floor wins the wall election) and enforce MIN_WALL_HEIGHT there.
      const highestOnWall = carriedMax !== undefined ? carriedMax : support.elevation
      const wallLocalRise =
        rise > 0 ? Math.max(0, Math.min(rise, highestOnWall - effectiveProbed)) : 0
      const wallBound = flatBound - wallLocalRise - constructionLift
      if (wallBound < tightestBound) tightestBound = wallBound
    }
  }

  if (Number.isFinite(tightestBound) && proposedElevation > tightestBound) {
    return { elevation: tightestBound, clamped: true }
  }

  return { elevation: proposedElevation, clamped: false }
}

/**
 * Static upper bound for a slab-elevation drag: probe the election with
 * the slab raised above every sibling and the storey plane. If any
 * plane-bound wall would elect it there, the drag may not pass
 * `storeyHeight - MIN_WALL_HEIGHT - maxWallLocalRise`; otherwise unbounded.
 */
export function getSlabElevationUpperBound(
  slab: SlabNode,
  levelWalls: WallNode[],
  levelSlabs: readonly SlabNode[],
  storeyHeight: number,
  nodes?: Readonly<Record<string, AnyNode>>,
): number {
  const probe =
    Math.max(storeyHeight, ...levelSlabs.map((candidate) => getSlabMaxElevation(candidate))) + 1
  const result = clampSlabElevationForWalls(
    probe,
    slab,
    levelWalls,
    levelSlabs,
    storeyHeight,
    nodes,
  )
  return result.clamped ? result.elevation : Number.POSITIVE_INFINITY
}

/**
 * Point-in-polygon test using ray casting algorithm.
 */
export function pointInPolygon(px: number, pz: number, polygon: Array<[number, number]>): boolean {
  const n = polygon.length
  if (n < 3) return false
  let inside = false
  let prev = polygon[n - 1]!
  let xj = prev[0]
  let zj = prev[1]
  for (let i = 0; i < n; i++) {
    const curr = polygon[i]!
    const xi = curr[0]
    const zi = curr[1]

    if (zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) {
      inside = !inside
    }
    xj = xi
    zj = zi
  }
  return inside
}

// Ray-cast pointInPolygon is unreliable for points exactly on the polygon
// boundary: the answer flips depending on which side of the polygon the edge
// is on. Interval classification below therefore treats "within this distance
// of the boundary" as inside explicitly, so walls sitting exactly on a slab
// edge (the common case — auto-slab polygons derive from wall centerlines)
// classify identically on every side of the slab.
const ON_BOUNDARY_EPSILON = 1e-4
const ON_BOUNDARY_EPSILON_SQ = ON_BOUNDARY_EPSILON * ON_BOUNDARY_EPSILON

export function pointOnPolygonBoundary(
  px: number,
  pz: number,
  polygon: Array<[number, number]>,
): boolean {
  const n = polygon.length
  if (n === 0) return false
  let prev = polygon[n - 1]!
  let ax = prev[0]
  let az = prev[1]
  for (let i = 0; i < n; i++) {
    const curr = polygon[i]!
    const bx = curr[0]
    const bz = curr[1]
    const minX = Math.min(ax, bx)
    const maxX = Math.max(ax, bx)
    if (px >= minX - ON_BOUNDARY_EPSILON && px <= maxX + ON_BOUNDARY_EPSILON) {
      const minZ = Math.min(az, bz)
      const maxZ = Math.max(az, bz)
      if (pz >= minZ - ON_BOUNDARY_EPSILON && pz <= maxZ + ON_BOUNDARY_EPSILON) {
        const dx = bx - ax
        const dz = bz - az
        const lenSq = dx * dx + dz * dz
        let distSq: number
        if (lenSq < 1e-18) {
          const ex = px - ax
          const ez = pz - az
          distSq = ex * ex + ez * ez
        } else {
          let t = ((px - ax) * dx + (pz - az) * dz) / lenSq
          if (t < 0) t = 0
          else if (t > 1) t = 1
          const ex = px - (ax + dx * t)
          const ez = pz - (az + dz * t)
          distSq = ex * ex + ez * ez
        }
        if (distSq <= ON_BOUNDARY_EPSILON_SQ) return true
      }
    }
    ax = bx
    az = bz
  }
  return false
}

/** Sub-interval along a segment or polyline: [start, end] in length units. */
type LengthInterval = [number, number]

function mergeIntervals(intervals: LengthInterval[]): LengthInterval[] {
  if (intervals.length <= 1) return intervals
  const sorted = [...intervals].sort((a, b) => a[0] - b[0])
  const merged: LengthInterval[] = [[sorted[0]![0], sorted[0]![1]]]
  for (let i = 1; i < sorted.length; i++) {
    const [intervalStart, intervalEnd] = sorted[i]!
    const last = merged[merged.length - 1]!
    if (intervalStart <= last[1] + 1e-9) {
      last[1] = Math.max(last[1], intervalEnd)
    } else {
      merged.push([intervalStart, intervalEnd])
    }
  }
  return merged
}

/** Total length of a merged (sorted, disjoint) interval list. */
function intervalsLength(intervals: readonly LengthInterval[]): number {
  let total = 0
  for (const [intervalStart, intervalEnd] of intervals) total += intervalEnd - intervalStart
  return total
}

/** `base` minus `cut`. Both inputs may be unsorted; the result is merged. */
function subtractIntervals(base: LengthInterval[], cut: LengthInterval[]): LengthInterval[] {
  if (base.length === 0 || cut.length === 0) return mergeIntervals(base)
  const cuts = mergeIntervals(cut)
  const result: LengthInterval[] = []
  for (const [baseStart, baseEnd] of mergeIntervals(base)) {
    let cursor = baseStart
    for (const [cutStart, cutEnd] of cuts) {
      if (cutEnd <= cursor) continue
      if (cutStart >= baseEnd) break
      if (cutStart > cursor) result.push([cursor, cutStart])
      cursor = cutEnd
      if (cursor >= baseEnd) break
    }
    if (cursor < baseEnd) result.push([cursor, baseEnd])
  }
  return result
}

/**
 * Sub-intervals of segment (ax,az)→(bx,bz) that lie inside the polygon (and,
 * when `includeBoundary`, on its boundary), as [t0, t1] fractions of the
 * segment. The segment is split at every crossing with a polygon edge and
 * each sub-interval is classified by its midpoint, so no test point ever
 * sits on a crossing.
 */
function ringBounds(polygon: Array<[number, number]>): SupportBounds {
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i]!
    const x = p[0]
    const z = p[1]
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minX, minZ, maxX, maxZ }
}

function segmentInsideIntervals(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  polygon: Array<[number, number]>,
  includeBoundary: boolean,
  bounds?: SupportBounds,
): LengthInterval[] {
  const dx = bx - ax
  const dz = bz - az
  if (dx * dx + dz * dz < 1e-18) return []

  const segMinX = Math.min(ax, bx) - ON_BOUNDARY_EPSILON
  const segMaxX = Math.max(ax, bx) + ON_BOUNDARY_EPSILON
  const segMinZ = Math.min(az, bz) - ON_BOUNDARY_EPSILON
  const segMaxZ = Math.max(az, bz) + ON_BOUNDARY_EPSILON
  if (
    bounds &&
    (segMaxX < bounds.minX ||
      segMinX > bounds.maxX ||
      segMaxZ < bounds.minZ ||
      segMinZ > bounds.maxZ)
  ) {
    return []
  }

  const ts = [0, 1]
  const n = polygon.length
  if (n < 3) return []
  let prev = polygon[n - 1]!
  let px = prev[0]
  let pz = prev[1]
  for (let i = 0; i < n; i++) {
    const curr = polygon[i]!
    const qx = curr[0]
    const qz = curr[1]
    if (
      !(
        (px < segMinX && qx < segMinX) ||
        (px > segMaxX && qx > segMaxX) ||
        (pz < segMinZ && qz < segMinZ) ||
        (pz > segMaxZ && qz > segMaxZ)
      )
    ) {
      const ex = qx - px
      const ez = qz - pz
      const denom = dx * ez - dz * ex
      if (Math.abs(denom) >= 1e-12) {
        const t = ((px - ax) * ez - (pz - az) * ex) / denom
        if (t > 0 && t < 1) {
          const s = ((px - ax) * dz - (pz - az) * dx) / denom
          if (s >= -1e-9 && s <= 1 + 1e-9) ts.push(t)
        }
      }
    }
    px = qx
    pz = qz
  }
  if (ts.length > 2) ts.sort((a, b) => a - b)

  const inside: LengthInterval[] = []
  for (let i = 1; i < ts.length; i++) {
    const t0 = ts[i - 1]!
    const t1 = ts[i]!
    if (t1 - t0 < 1e-9) continue
    const tm = (t0 + t1) / 2
    const mx = ax + dx * tm
    const mz = az + dz * tm
    const midpointInside = pointOnPolygonBoundary(mx, mz, polygon)
      ? includeBoundary
      : pointInPolygon(mx, mz, polygon)
    if (midpointInside) inside.push([t0, t1])
  }
  return inside
}

function polylineLength(points: Array<{ x: number; y: number }>): number {
  let total = 0
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y)
  }
  return total
}

function polylinePointAt(
  points: Array<{ x: number; y: number }>,
  distance: number,
): { x: number; y: number } {
  if (points.length === 0) return { x: 0, y: 0 }
  if (points.length === 1 || distance <= 0) return points[0]!
  let remaining = distance
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!
    const b = points[i]!
    const segLen = Math.hypot(b.x - a.x, b.y - a.y)
    if (segLen < 1e-12) continue
    if (remaining <= segLen) {
      const t = remaining / segLen
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
    }
    remaining -= segLen
  }
  return points[points.length - 1]!
}

/**
 * Inside sub-intervals of a polyline against a polygon, in cumulative
 * arc-length units from the polyline start (merged, disjoint). Boundary
 * contact counts as inside for slab support (walls sit exactly on slab
 * edges — see ON_BOUNDARY_EPSILON above); hole callers pass
 * `includeBoundary: false` so a wall running along a stairwell hole's
 * rim keeps the rim's support.
 */
function polylineInsideIntervals(
  points: Array<{ x: number; y: number }>,
  polygon: Array<[number, number]>,
  includeBoundary = true,
  cachedBounds?: SupportBounds,
): LengthInterval[] {
  const bounds = cachedBounds ?? (polygon.length >= 3 ? ringBounds(polygon) : undefined)
  const intervals: LengthInterval[] = []
  let offset = 0
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!
    const b = points[i]!
    const segmentLength = Math.hypot(b.x - a.x, b.y - a.y)
    if (segmentLength < 1e-9) continue
    for (const [t0, t1] of segmentInsideIntervals(
      a.x,
      a.y,
      b.x,
      b.y,
      polygon,
      includeBoundary,
      bounds,
    )) {
      intervals.push([offset + t0 * segmentLength, offset + t1 * segmentLength])
    }
    offset += segmentLength
  }
  return mergeIntervals(intervals)
}

export type WallOverlapInput = {
  base?: { value?: number }
  start: [number, number]
  end: [number, number]
  curveOffset?: number
  thickness?: number
  justification?: WallJustification
  supportOffset?: number
  /** Authored body height; absent for a plane-bound wall (its top is the storey plane). */
  height?: number
  /** What its top follows, or the shape it kept of it: its height came of its base, not the reverse. */
  top?: object
  topProfile?: object
}

// Minimum length of wall that must lie on/inside a slab polygon before the
// wall counts as overlapping it. Point contact (a perpendicular wall butting
// into a room's edge) clips to ~zero length and never reaches this, so such
// walls don't follow the slab's elevation.
const WALL_SLAB_MIN_OVERLAP = 0.05

/**
 * Centerline of the wall plus its two face lines (centerline offset by
 * ±halfThickness). The face lines catch walls whose centerline sits on or
 * just outside the slab boundary but whose body reaches onto the slab —
 * e.g. slab polygons drawn to the room's interior faces.
 */
function wallTestPolylines(
  start: [number, number],
  end: [number, number],
  curveOffset: number,
  wall: WallOverlapInput,
): Array<Array<{ x: number; y: number }>> {
  const wallLike = { start, end, curveOffset }
  const { a, b } = getWallFaceOffsets({
    ...wall,
    thickness: Math.max(wall.thickness ?? DEFAULT_WALL_THICKNESS, 0),
  })
  if (curveOffset !== 0 && isCurvedWall(wallLike)) {
    const count = 16
    const center: Array<{ x: number; y: number }> = []
    const left: Array<{ x: number; y: number }> = []
    const right: Array<{ x: number; y: number }> = []
    for (let i = 0; i <= count; i++) {
      const frame = getWallCurveFrameAt(wallLike, i / count)
      center.push(frame.point)
      left.push({
        x: frame.point.x + frame.normal.x * a,
        y: frame.point.y + frame.normal.y * a,
      })
      right.push({
        x: frame.point.x - frame.normal.x * -b,
        y: frame.point.y - frame.normal.y * -b,
      })
    }
    return a - b > 0 ? [center, left, right] : [center]
  }

  const center = [
    { x: start[0], y: start[1] },
    { x: end[0], y: end[1] },
  ]
  const dx = end[0] - start[0]
  const dz = end[1] - start[1]
  const len = Math.hypot(dx, dz)
  if (len < 1e-10 || a - b <= 0) return [center]
  const nx = (-dz / len) * a
  const nz = (dx / len) * a
  const rx = (-dz / len) * -b
  const rz = (dx / len) * -b
  return [
    center,
    [
      { x: start[0] + nx, y: start[1] + nz },
      { x: end[0] + nx, y: end[1] + nz },
    ],
    [
      { x: start[0] - rx, y: start[1] - rz },
      { x: end[0] - rx, y: end[1] - rz },
    ],
  ]
}

/**
 * Test whether a wall overlaps a slab polygon along a segment of its length.
 *
 * The wall's centerline and both face lines are clipped against the polygon;
 * the wall overlaps when the longest clipped inside-or-on-boundary length
 * exceeds a threshold (5cm, halved for very short walls). Because interval
 * midpoints classify "on the boundary" as inside explicitly (never by
 * ray-cast tie-breaking), a wall sitting exactly on a slab edge resolves
 * identically on every side of the slab.
 *
 * A wall that only touches the polygon at a point — a perpendicular wall
 * butting into a room's edge, or a corner-to-corner touch — clips to ~zero
 * length and does NOT overlap.
 */
export function wallOverlapsPolygon(
  startOrWall: [number, number] | WallOverlapInput,
  endOrPolygon: [number, number] | Array<[number, number]>,
  polygonArg?: Array<[number, number]>,
): boolean {
  // Two call shapes:
  //   wallOverlapsPolygon(wallLike, polygon) — preferred; curve-aware
  //   wallOverlapsPolygon(start, end, polygon) — legacy chord-only
  let start: [number, number]
  let end: [number, number]
  let polygon: Array<[number, number]>
  let curveOffset = 0
  let thickness = DEFAULT_WALL_THICKNESS
  let justification: WallJustification | undefined
  if (Array.isArray(startOrWall)) {
    start = startOrWall as [number, number]
    end = endOrPolygon as [number, number]
    polygon = polygonArg as Array<[number, number]>
  } else {
    start = startOrWall.start
    end = startOrWall.end
    curveOffset = startOrWall.curveOffset ?? 0
    thickness = startOrWall.thickness ?? DEFAULT_WALL_THICKNESS
    justification = startOrWall.justification
    polygon = endOrPolygon as Array<[number, number]>
  }
  return wallOverlapsSlabFootprint({ start, end, curveOffset, thickness, justification }, polygon)
}

/**
 * {@link wallOverlapsPolygon} with the slab's stored holes subtracted from
 * the covered length: a wall whose band only reaches the polygon inside a
 * hole does not overlap. Hole boundaries keep coverage (rim convention —
 * see {@link computeWallSlabSupport}). Polygon boundary contact counts as
 * covered, so a wall sitting exactly on a slab edge resolves identically
 * on every side of the slab. Pure.
 */
export function wallOverlapsSlabFootprint(
  wallLike: WallOverlapInput,
  polygon: Array<[number, number]>,
  holes?: ReadonlyArray<Array<[number, number]>>,
): boolean {
  const { start, end, curveOffset = 0 } = wallLike

  const polylines = wallTestPolylines(start, end, curveOffset, wallLike)
  const centerLength = polylineLength(polylines[0]!)
  if (centerLength < 1e-9) return false

  let overlap = 0
  for (const line of polylines) {
    let intervals = polylineInsideIntervals(line, polygon)
    for (const hole of holes ?? []) {
      if (intervals.length === 0) break
      if (hole.length < 3) continue
      intervals = subtractIntervals(intervals, polylineInsideIntervals(line, hole, false))
    }
    overlap = Math.max(overlap, intervalsLength(intervals))
  }
  const threshold = Math.max(1e-3, Math.min(WALL_SLAB_MIN_OVERLAP, centerLength * 0.5))
  return overlap >= threshold
}

/**
 * Tolerance for the pointer-decided support cap: a slab still counts as
 * "the surface you're pointing at (or below)" when its walking surface is
 * within this many meters ABOVE the pointed elevation. Absorbs elevation
 * noise between the ray hit and slab tops without letting a deck hanging
 * clearly above the hit point capture the election. Defined here (rather
 * than in the spatial-grid manager, which re-exports it) so the wall
 * election below can honour the same cap without an import cycle.
 */
export const SUPPORT_ELEVATION_EPSILON = 0.05

// A slab elevation must support at least this fraction of the wall's
// length before it can dictate the wall's base. Below majority, a raised
// slab reaching one endpoint would hoist the whole wall off the floor
// that actually carries it.
const WALL_SLAB_SUPPORT_MAJORITY = 0.5

// Slabs whose elevations differ by less than this pool their support:
// a wall shared between two rooms' slabs is covered roughly half by
// each, and must still follow their common elevation.
const WALL_SLAB_ELEVATION_POOL_EPSILON = 1e-4

/**
 * Base elevation for a wall, decided by which slabs actually SUPPORT it.
 *
 * Support is measured as covered length: the wall's centerline and face
 * lines are clipped against each slab's RENDERED footprint
 * (`getRenderableSlabPolygon` with the level walls + siblings, not the
 * stored polygon — legacy polygons stored at wall faces or with old
 * baked offsets fall short of the wall body, but their band-adopted
 * rendered edge reaches the wall's outer face) minus the slab's stored
 * holes (holes are data, never render-offset). A slab supporting less
 * than `WALL_SLAB_MIN_OVERLAP` of the wall is ignored entirely (point
 * contact, endpoint grazes).
 *
 * Auto plates use their zones' reference footprints from `nodes` before this
 * adoption step; their full stored wall coverage must not own both wall faces.
 * Pass the scene snapshot when querying plates.
 *
 * Same-elevation slabs pool their coverage. `elevation` is elected from
 * the wall's carrying profile: per arc segment, the highest support on
 * each face, then the min across supported faces — so a slab that only
 * brushes one face (e.g. an elevated deck adjacent along the outer face)
 * never lifts the wall origin. The highest carrying elevation covering
 * at least `WALL_SLAB_SUPPORT_MAJORITY` of the wall wins, or the
 * best-covered carrying elevation when none reaches majority.
 * `baseElevation` only fills down
 * where a lower support remains exposed on a wall face after higher,
 * overlapping support is accounted for. Coincident floor/platform slabs
 * therefore keep the wall on the platform, while slabs on opposite wall
 * sides bridge correctly. A slab touching only one endpoint never enters
 * either result. Pure;
 * exported for tests.
 */
export type WallSlabSupport = {
  /** Existing wall-relative floor elevation used by hosted children and wall height. */
  elevation: number
  /** Slab whose elevation won the election, or null when the wall has no support. */
  electedSlabId: string | null
  /** Lowest exposed adjacent support; wall geometry fills down to this elevation. */
  baseElevation: number
  /** Piecewise bottom elevation along the wall centerline, in normalized arc-length units. */
  baseSegments: WallSlabSupportSegment[]
  /** Room-facing bottoms; independent of the hosted-child support datum. */
  faceDatum: { a: WallSlabSupportSegment[]; b: WallSlabSupportSegment[] }
  faceBottom: { a: WallSlabSupportSegment[]; b: WallSlabSupportSegment[] }
  /** Highest baseSegment endpoint carried by each slab ID (populated on sloped walls). */
  carriedMaxBySlab?: Readonly<Record<string, number>>
}

export type WallSlabSupportSegment = {
  start: number
  end: number
  elevation: number
  /** Terrain runs interpolate linearly; omitted for flat room/support spans. */
  endElevation?: number
}

/**
 * `preferredSlabId` is a persisted support host (`wall.supportSlabId`):
 * while that slab is still in the candidate set (still overlaps the wall
 * band with enough covered length), the elected `elevation` is pinned to
 * it instead of the majority/best-coverage election. `baseSegments` /
 * `baseElevation` (fill-down) still derive from ALL supporting slabs
 * unchanged. A preferred slab that no longer qualifies is silently
 * ignored — deliberately never cleared here, so the host resumes if the
 * slab's polygon returns (only slab deletion strips the stored field).
 *
 * `maxElevation` is the pointer-decided support cap (level-local Y, same
 * semantics as the item election): when set, elevation groups whose
 * walking surface sits above `maxElevation + SUPPORT_ELEVATION_EPSILON`
 * are excluded from the majority/best election — a deck hanging above the
 * surface the cursor ray actually hit never captures the elected base.
 * `baseSegments` / `baseElevation` stay uncapped (geometry fill-down), and
 * an explicit `preferredSlabId` still wins over the cap.
 *
 * `levelBase` is what "no slab supports this here" evaluates to — the
 * sculpted ground under the wall (`levelBaseElevationAt`), or 0 for a level
 * with no terrain under it. A caller-resolved scalar rather than a terrain
 * lookup in here, so this stays pure and the sample stays at the wall's own
 * XZ. It substitutes for every place this function used to write a literal
 * `0`, and nowhere else: a slab that supports the wall's faces still wins
 * outright, so a slab pad on a hillside keeps its wall at the pad's
 * elevation instead of being overruled by the ground around it. The one
 * clamp — center-only support, where the old code already clamped a
 * recessed slab up to `0` so a wall over a pool didn't sink — generalizes to
 * "never below the ground", which is the same rule with the ground no longer
 * assumed flat.
 *
 * `baseAt` optionally supplies the live level-base sampler for geometry face
 * profiles. The spatial grid keeps it stable until its support inputs change;
 * pure callers default to persisted terrain from `nodes`.
 */
// A rendered slab polygon depends only on the slab set and the level's walls,
// never on the wall being tested — but a per-frame pass asks for support once
// per wall, so the identical polygons were rebuilt for every wall on the level
// (and each rebuild scans all of `levelWalls`). Keyed on array identity: the
// caller derives those arrays once and only rebuilds them when the scene or a
// live preview changes, so a hit means the inputs are the same objects.
type PolygonState = {
  polygons: Map<string, MultiPolygon>
  slabs: SlabNode[]
  partsBySlabId: Map<string, SlabNode[]>
  prepared: ReturnType<typeof prepareSlabPolygonContext>
}

let polygonMemoSlabs: readonly SlabNode[] | null = null
let polygonMemoWalls: readonly WallNode[] | null = null
let polygonMemoNodes: Readonly<Record<string, AnyNode>> | undefined
const polygonSets = new Map<string, PolygonState>()
const lastPolygonStateByLevel = new Map<string, PolygonState>()
let polygonMemo = new Map<string, MultiPolygon>()
let supportSlabs: SlabNode[] = []
let currentPartsBySlabId = new Map<string, SlabNode[]>()
let preparedPolygons: ReturnType<typeof prepareSlabPolygonContext>

const basePlatePolygonCache = new WeakMap<SlabNode, MultiPolygon>()
const autoSlabPartsCache = new WeakMap<
  SlabNode,
  { zoneRefs: readonly ZoneNode[]; parts: SlabNode[] }
>()
const immutableObjIds = new WeakMap<object, number>()
let nextImmutableObjId = 0

function immutableObjId(obj: object): number {
  let id = immutableObjIds.get(obj)
  if (id === undefined) {
    id = ++nextImmutableObjId
    immutableObjIds.set(obj, id)
  }
  return id
}

function isDeeplyFrozenRing(ring: ReadonlyArray<readonly [number, number]>): boolean {
  if (!Object.isFrozen(ring)) return false
  for (let i = 0; i < ring.length; i++) {
    if (!Object.isFrozen(ring[i])) return false
  }
  return true
}

function isDeeplyFrozenZoneGeometry(zone: ZoneNode): boolean {
  if (!Object.isFrozen(zone) || !isDeeplyFrozenRing(zone.polygon)) return false
  if (zone.holes) {
    if (!Object.isFrozen(zone.holes)) return false
    for (let h = 0; h < zone.holes.length; h++) {
      if (!isDeeplyFrozenRing(zone.holes[h]!)) return false
    }
  }
  return true
}

function areSupportSlabsFrozen(
  slabs: readonly SlabNode[],
  nodes?: Readonly<Record<string, AnyNode>>,
): boolean {
  const immutableRecord =
    nodes !== undefined && (isImmutableNodeRecord(nodes) || hasImmutableNodeBase(nodes))
  for (let i = 0; i < slabs.length; i++) {
    const slab = slabs[i]!
    if (!Object.isFrozen(slab)) return false
    if (!immutableRecord) {
      if (!isDeeplyFrozenSlabGeometry(slab)) return false
      if (slab.zoneIds && !Object.isFrozen(slab.zoneIds)) return false
    }
  }
  if (nodes) {
    for (let i = 0; i < slabs.length; i++) {
      const slab = slabs[i]!
      if (slab.boundary === 'auto' && !slab.plateRole && slab.zoneIds?.length) {
        for (let j = 0; j < slab.zoneIds.length; j++) {
          const zone = roomById(nodes, slab.zoneIds[j]!)
          if (zone) {
            if (!Object.isFrozen(zone)) return false
            if (!immutableRecord && !isDeeplyFrozenZoneGeometry(zone)) return false
          }
        }
      }
    }
  }
  return true
}

function areAllNodesFrozen(
  slabs: readonly SlabNode[],
  levelWalls: readonly WallNode[],
  nodes?: Readonly<Record<string, AnyNode>>,
): boolean {
  if (!areSupportSlabsFrozen(slabs, nodes)) return false
  const immutableRecord =
    nodes !== undefined && (isImmutableNodeRecord(nodes) || hasImmutableNodeBase(nodes))
  for (let i = 0; i < levelWalls.length; i++) {
    const wall = levelWalls[i]!
    if (!Object.isFrozen(wall)) return false
    if (!immutableRecord && (!Object.isFrozen(wall.start) || !Object.isFrozen(wall.end)))
      return false
  }
  return true
}

function sameRefs<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isDeeplyFrozenSlabGeometry(slab: SlabNode): boolean {
  if (!Object.isFrozen(slab) || !Object.isFrozen(slab.polygon)) return false
  for (let i = 0; i < slab.polygon.length; i++) {
    if (!Object.isFrozen(slab.polygon[i])) return false
  }
  if (slab.holes) {
    if (!Object.isFrozen(slab.holes)) return false
    for (let h = 0; h < slab.holes.length; h++) {
      const hole = slab.holes[h]!
      if (!Object.isFrozen(hole)) return false
      for (let i = 0; i < hole.length; i++) {
        if (!Object.isFrozen(hole[i])) return false
      }
    }
  }
  return true
}

function ensurePolygonState(
  slabs: readonly SlabNode[],
  levelWalls: WallNode[],
  nodes?: Readonly<Record<string, AnyNode>>,
): void {
  if (polygonMemoSlabs === slabs && polygonMemoWalls === levelWalls && polygonMemoNodes === nodes)
    return
  polygonMemoSlabs = slabs
  polygonMemoWalls = levelWalls
  polygonMemoNodes = nodes

  const allFrozen = areAllNodesFrozen(slabs, levelWalls, nodes)
  let signature: string
  if (allFrozen) {
    let s = 'F:'
    for (let i = 0; i < slabs.length; i++) {
      if (i > 0) s += ','
      s += immutableObjId(slabs[i]!)
    }
    s += '|'
    for (let i = 0; i < levelWalls.length; i++) {
      if (i > 0) s += ','
      s += immutableObjId(levelWalls[i]!)
    }
    s += '|'
    for (let i = 0; i < slabs.length; i++) {
      const slab = slabs[i]!
      if (slab.boundary === 'auto' && !slab.plateRole && slab.zoneIds?.length) {
        s += `${immutableObjId(slab)}:`
        for (let j = 0; j < slab.zoneIds.length; j++) {
          const id = slab.zoneIds[j]!
          const zone = nodes?.[id]?.type === 'zone' ? nodes?.[id] : undefined
          s += zone ? `${immutableObjId(zone)},` : `${id},`
        }
        s += ';'
      }
    }
    signature = s
  } else {
    signature = JSON.stringify([
      slabs,
      levelWalls.map((wall) => [
        wall.id,
        wall.start,
        wall.end,
        wall.curveOffset,
        wall.thickness,
        wall.justification,
      ]),
      slabs.flatMap((slab) =>
        slab.boundary === 'auto' && !slab.plateRole
          ? (slab.zoneIds ?? []).map((id) => {
              const zone = nodes?.[id]?.type === 'zone' ? nodes?.[id] : undefined
              return zone ? [id, zone.polygon, zone.holes] : id
            })
          : [],
      ),
    ])
  }

  const hit = polygonSets.get(signature)
  if (hit) {
    polygonMemo = hit.polygons
    supportSlabs = hit.slabs
    currentPartsBySlabId = hit.partsBySlabId
    preparedPolygons = hit.prepared
    return
  }

  // Unwrap tracked reader proxies after computing `signature` so module-level
  // `polygonSets` never retains scene-scoped proxies across environment disposal.
  const rawSlabs = allFrozen ? slabs : slabs.map(untracked)
  const rawWalls = allFrozen ? levelWalls : levelWalls.map(untracked)

  const nextSupportSlabs: SlabNode[] = []
  const partsBySlabId = new Map<string, SlabNode[]>()
  for (let i = 0; i < rawSlabs.length; i++) {
    const source = rawSlabs[i]!
    if (
      source.support === 'open' ||
      source.plateRole === 'platform' ||
      source.plateRole === 'sunken'
    )
      continue
    let parts: SlabNode[]
    if (source.plateRole === 'base') {
      parts = [source]
    } else if (source.boundary === 'auto' && source.zoneIds?.length) {
      const zoneNodes: ZoneNode[] = []
      for (let j = 0; j < source.zoneIds.length; j++) {
        const zone = untracked(roomById(nodes, source.zoneIds[j]!))
        if (zone) zoneNodes.push(zone)
      }
      if (!zoneNodes.length) {
        parts = [source]
      } else {
        const cachedParts = allFrozen ? autoSlabPartsCache.get(source) : undefined
        if (cachedParts && sameRefs(cachedParts.zoneRefs, zoneNodes)) {
          parts = cachedParts.parts
        } else {
          const zones = zoneNodes.map((zone) => ({
            outer: zone.polygon,
            holes: zone.holes ?? [],
          }))
          parts = intersection(
            { outer: source.polygon, holes: source.holes ?? [] },
            union(zones),
          ).map((part) => ({
            ...source,
            boundary: undefined,
            polygon: part.outer,
            holes: part.holes,
          }))
          if (allFrozen) autoSlabPartsCache.set(source, { zoneRefs: zoneNodes, parts })
        }
      }
    } else {
      parts = [source]
    }
    const existing = partsBySlabId.get(source.id)
    if (existing) {
      for (let p = 0; p < parts.length; p++) existing.push(parts[p]!)
    } else {
      partsBySlabId.set(source.id, [...parts])
    }
    for (let p = 0; p < parts.length; p++) nextSupportSlabs.push(parts[p]!)
  }

  const levelKey = allFrozen ? (rawWalls[0]?.parentId ?? rawSlabs[0]?.parentId ?? null) : null
  const prevState = levelKey ? lastPolygonStateByLevel.get(levelKey) : undefined

  const nextPrepared = prepareSlabPolygonContext(
    { walls: rawWalls, siblingSlabs: nextSupportSlabs },
    prevState?.prepared,
  )
  const nextPolygons = new Map<string, MultiPolygon>()
  if (prevState) {
    const isAffected = slabPolygonContextChanges(prevState.prepared, nextPrepared)
    for (const [slabId, prevPoly] of prevState.polygons) {
      const prevParts = prevState.partsBySlabId.get(slabId)
      const nextParts = partsBySlabId.get(slabId)
      if (!prevParts || !nextParts || !sameRefs(prevParts, nextParts)) continue
      let affected = false
      for (let p = 0; p < nextParts.length; p++) {
        if (isAffected(nextParts[p]!)) {
          affected = true
          break
        }
      }
      if (!affected) nextPolygons.set(slabId, prevPoly)
    }
  }

  const state: PolygonState = {
    polygons: nextPolygons,
    slabs: nextSupportSlabs,
    partsBySlabId,
    prepared: nextPrepared,
  }
  polygonMemo = nextPolygons
  supportSlabs = nextSupportSlabs
  currentPartsBySlabId = partsBySlabId
  preparedPolygons = nextPrepared

  if (polygonSets.size >= 64) polygonSets.delete(polygonSets.keys().next().value!)
  polygonSets.set(signature, state)
  if (levelKey) {
    lastPolygonStateByLevel.set(levelKey, state)
    if (lastPolygonStateByLevel.size > 64) {
      lastPolygonStateByLevel.delete(lastPolygonStateByLevel.keys().next().value!)
    }
  }
}

function renderedSlabPolygon(
  slab: SlabNode,
  slabs: readonly SlabNode[],
  levelWalls: WallNode[],
  nodes?: Readonly<Record<string, AnyNode>>,
): MultiPolygon {
  if (slab.plateRole === 'base') {
    const cachedBase = basePlatePolygonCache.get(slab)
    if (cachedBase) return cachedBase
    const result: MultiPolygon = [{ outer: slab.polygon, holes: slab.holes ?? [] }]
    if (isDeeplyFrozenSlabGeometry(slab)) basePlatePolygonCache.set(slab, result)
    return result
  }
  ensurePolygonState(slabs, levelWalls, nodes)
  const cached = polygonMemo.get(slab.id)
  if (cached) return cached
  // Keep the pre-plate face/seam election. Full wall coverage belongs to rendering.
  const parts = currentPartsBySlabId.get(slab.id) ?? []
  const polygons = parts.map((source) => ({
    outer: getRenderableSlabPolygon(source, scopeSlabPolygonContext(source, preparedPolygons)),
    holes: source.holes ?? [],
  }))
  polygonMemo.set(slab.id, polygons)
  return polygons
}

function appendBaseSegment(
  segments: WallSlabSupportSegment[],
  start: number,
  end: number,
  elevation: number,
) {
  const previous = segments.at(-1)
  if (
    previous &&
    previous.endElevation === undefined &&
    Math.abs(previous.elevation - elevation) <= WALL_SLAB_ELEVATION_POOL_EPSILON
  )
    previous.end = end
  else segments.push({ start, end, elevation })
}

function appendSlopedBaseSegment(
  segments: WallSlabSupportSegment[],
  start: number,
  end: number,
  elevation: number,
  endElevation: number,
) {
  if (end - start < 1e-7) return
  if (Math.abs(elevation - endElevation) <= 1e-6) {
    appendBaseSegment(segments, start, end, (elevation + endElevation) / 2)
    return
  }
  const previous = segments.at(-1)
  if (
    previous?.endElevation !== undefined &&
    Math.abs(previous.end - start) <= 1e-7 &&
    Math.abs(previous.endElevation - elevation) <= 1e-6 &&
    Math.abs(
      (previous.endElevation - previous.elevation) / (previous.end - previous.start) -
        (endElevation - elevation) / (end - start),
    ) <= 1e-5
  ) {
    previous.end = end
    previous.endElevation = endElevation
  } else {
    segments.push({ start, end, elevation, endElevation })
  }
}

type RoomFaceBases = Record<'a' | 'b', Array<WallSlabSupportSegment & { thickness: number }>>

type MemoSlabEntry = {
  slab: SlabNode
  renderedPolygon: MultiPolygon
  bounds: SupportBounds
  partBounds: PartBounds[]
  elevation: number
  thickness: number
}

type RawWallSlabSupport = {
  band: SupportBounds
  wallLength: number
  elevation: number
  electedSlabId: string | null
  baseElevation: number
  baseSegments: WallSlabSupportSegment[]
  rawFaceDatumA: WallSlabSupportSegment[]
  rawFaceDatumB: WallSlabSupportSegment[]
  carriedMaxBySlab?: Readonly<Record<string, number>>
}

type PrevLevelSupportCache = {
  hasBasePlate: boolean
  levelHeight: number | undefined
  slabById: Map<string, MemoSlabEntry>
  rawByKey: Map<string, RawWallSlabSupport>
}

const slabSupportMetrics = {
  carriedRawCount: 0,
  recomputedRawCount: 0,
}

export function getSlabSupportMetrics() {
  return { ...slabSupportMetrics }
}

export function resetSlabSupportMetrics() {
  slabSupportMetrics.carriedRawCount = 0
  slabSupportMetrics.recomputedRawCount = 0
}

const prevLevelSupport = new Map<string, PrevLevelSupportCache>()

type SupportMemo = {
  slabs: readonly SlabNode[]
  nodes: Readonly<Record<string, AnyNode>> | undefined
  hasBasePlate: boolean
  carrySafe: boolean
  levelId: string | null
  levelHeight: number | undefined
  results: Map<string, WallSlabSupport>
  terrainResults?: { revision: object; results: Map<string, WallSlabSupport> }
  baseAt?: (x: number, z: number) => number
  roomBases?: Map<string, RoomFaceBases>
  wallByEndpoints?: Map<string, WallNode[]>
  slabEntries?: MemoSlabEntry[]
  carrySource?: {
    rawByKey: Map<string, RawWallSlabSupport>
    changedSlabBounds: SupportBounds[]
  }
  rawByKey?: Map<string, RawWallSlabSupport>
}
const supportMemo = new WeakMap<WallNode[], SupportMemo>()

function wallEndpointKey(start: [number, number], end: [number, number]): string {
  return `${start[0]},${start[1]},${end[0]},${end[1]}`
}

function findWallByEndpoints(
  memo: SupportMemo,
  levelWalls: readonly WallNode[],
  start: [number, number],
  end: [number, number],
  matchCurveAndJustification?: {
    curveOffset: number
    justification: WallJustification | undefined
  },
): WallNode | undefined {
  let index = memo.wallByEndpoints
  if (!index) {
    index = new Map()
    for (const wall of levelWalls) {
      const k = wallEndpointKey(wall.start, wall.end)
      const list = index.get(k)
      if (list) list.push(wall)
      else index.set(k, [wall])
    }
    memo.wallByEndpoints = index
  }
  const matches = index.get(wallEndpointKey(start, end))
  if (!matches) return undefined
  if (!matchCurveAndJustification) return matches[0]
  return matches.find(
    (candidate) =>
      (candidate.curveOffset ?? 0) === matchCurveAndJustification.curveOffset &&
      candidate.justification === matchCurveAndJustification.justification,
  )
}

function roomFaceBases(
  slabs: readonly SlabNode[],
  walls: WallNode[],
  nodes: Readonly<Record<string, AnyNode>> | undefined,
  memo: SupportMemo,
) {
  if (memo.roomBases) return memo.roomBases
  const result = new Map<string, RoomFaceBases>()
  memo.roomBases = result
  if (!nodes || !walls.length) return result
  const autoPlateByZoneId = new Map<string, SlabNode>()
  const basePlateByZoneId = new Map<string, SlabNode>()
  for (let i = 0; i < slabs.length; i++) {
    const slab = slabs[i]!
    const zoneIds = slab.zoneIds
    if (!zoneIds || zoneIds.length === 0) continue
    if (slab.boundary === 'auto' && slab.plateRole !== 'base') {
      for (let j = 0; j < zoneIds.length; j++) {
        const zId = zoneIds[j]!
        if (!autoPlateByZoneId.has(zId)) autoPlateByZoneId.set(zId, slab)
      }
    } else if (slab.plateRole === 'base') {
      for (let j = 0; j < zoneIds.length; j++) {
        const zId = zoneIds[j]!
        if (!basePlateByZoneId.has(zId)) basePlateByZoneId.set(zId, slab)
      }
    }
  }
  if (autoPlateByZoneId.size === 0 && basePlateByZoneId.size === 0) return result

  const levels = new Set(walls.map((wall) => wall.parentId))
  const singleLevelId = levels.size === 1 ? walls[0]!.parentId : undefined
  const rawZones =
    singleLevelId !== undefined
      ? roomsOf(nodes, singleLevelId)
      : queryNodes<ZoneNode>(nodes, { type: 'zone' })
  const zones = rawZones.filter(
    (node): node is ZoneNode =>
      node.spaceRole === 'room' && node.floor?.support !== 'open' && levels.has(node.parentId),
  )
  if (!zones.length) return result
  const rawSeparators =
    singleLevelId !== undefined
      ? queryNodes<SeparatorNode>(nodes, { type: 'separator', parentId: singleLevelId })
      : queryNodes<SeparatorNode>(nodes, { type: 'separator' })
  const separators = rawSeparators.filter((node) => levels.has(node.parentId))
  const wallById = new Map<string, WallNode>()
  for (const wall of walls) wallById.set(wall.id, wall)
  const exactZones = new Map(
    [...zones]
      .sort((a, b) => b.id.localeCompare(a.id))
      .map((zone) => [roomPolygonKey(zone.polygon, zone.holes), zone]),
  )
  let zoneBounds: Map<string, SupportBounds> | undefined
  const getZoneBounds = () => {
    if (!zoneBounds) {
      zoneBounds = new Map(
        zones.map((zone) => [zone.id, polygonBounds([{ outer: zone.polygon, holes: [] }])]),
      )
    }
    return zoneBounds
  }
  for (const room of floorRoomFaces([...walls, ...separators])) {
    let zone = exactZones.get(roomPolygonKey(room.referencePolygon, room.holes))
    if (!zone) {
      const polygon = { outer: room.referencePolygon, holes: room.holes }
      const bounds = polygonBounds([polygon])
      const boundsByZone = getZoneBounds()
      zone = zones
        .filter((candidate) => {
          const other = boundsByZone.get(candidate.id)!
          return (
            bounds.minX < other.maxX &&
            other.minX < bounds.maxX &&
            bounds.minZ < other.maxZ &&
            other.minZ < bounds.maxZ
          )
        })
        .map((candidate) => ({
          zone: candidate,
          overlap: area(
            intersection(polygon, { outer: candidate.polygon, holes: candidate.holes ?? [] }),
          ),
        }))
        .filter(({ overlap }) => overlap > 1e-6)
        .sort((a, b) => b.overlap - a.overlap || a.zone.id.localeCompare(b.zone.id))[0]?.zone
    }
    if (!zone) continue
    const plate = autoPlateByZoneId.get(zone.id) ?? basePlateByZoneId.get(zone.id)
    const elevation = plate
      ? plate.plateRole
        ? (zone.floor?.elevation ?? plate.elevation)
        : plate.elevation
      : undefined
    if (elevation === undefined || zone.hasFloor === false) continue
    for (const span of room.spans) {
      const wall = wallById.get(span.boundaryId)
      if (!wall) continue
      // Topology stations are chord parameters; support profiles use arc parameters.
      const station = (t: number) => {
        if (!isCurvedWall(wall) || t <= 0 || t >= 1) return t
        const dx = wall.end[0] - wall.start[0],
          dz = wall.end[1] - wall.start[1]
        let low = 0,
          high = 1
        for (let i = 0; i < 40; i++) {
          const mid = (low + high) / 2,
            point = getWallCurveFrameAt(wall, mid).point
          if (
            ((point.x - wall.start[0]) * dx + (point.y - wall.start[1]) * dz) /
              (dx * dx + dz * dz) <
            t
          )
            low = mid
          else high = mid
        }
        return (low + high) / 2
      }
      const bases = result.get(wall.id) ?? { a: [], b: [] }
      bases[span.face].push({
        start: station(span.t0),
        end: station(span.t1),
        elevation,
        thickness: plate?.thickness ?? 0.05,
      })
      result.set(wall.id, bases)
    }
  }
  return result
}

export function computeWallSlabSupport(
  wallLike: WallOverlapInput,
  slabs: readonly SlabNode[],
  levelWalls: WallNode[],
  preferredSlabId?: string | null,
  maxElevation?: number | null,
  levelBase = 0,
  nodes?: Readonly<Record<string, AnyNode>>,
  baseAt?: (x: number, z: number) => number,
  terrainRevision?: object,
  uncappedSlabId?: string,
): WallSlabSupport {
  const elevation = wallLike.base?.value
  if (elevation !== undefined) {
    const runs = [{ start: 0, end: 1, elevation }]
    return {
      elevation,
      electedSlabId: null,
      baseElevation: elevation,
      baseSegments: runs,
      faceDatum: { a: runs, b: runs },
      faceBottom: { a: runs, b: runs },
    }
  }
  let memo = supportMemo.get(levelWalls)
  if (!memo || memo.slabs !== slabs || memo.nodes !== nodes || memo.baseAt !== baseAt) {
    const hasBasePlate = slabs.some((slab) => slab.plateRole === 'base')
    const levelId = levelWalls[0]?.parentId ?? slabs[0]?.parentId ?? null
    const wallLevelNode =
      levelWalls[0]?.parentId && nodes ? nodes[levelWalls[0].parentId] : undefined
    memo = {
      slabs,
      nodes,
      hasBasePlate,
      // Raw support stores slab geometry and numeric wall profiles, never wall records.
      // Mutable gesture walls must invalidate projections, but not distant slab support.
      carrySafe: areSupportSlabsFrozen(slabs, nodes),
      levelId,
      levelHeight: (wallLevelNode?.type === 'level' ? wallLevelNode : undefined)?.height,
      baseAt,
      results: new Map(),
    }
    supportMemo.set(levelWalls, memo)
  }
  const key = `${wallLike.start[0]},${wallLike.start[1]},${wallLike.end[0]},${wallLike.end[1]},${wallLike.curveOffset ?? 0},${wallLike.thickness ?? DEFAULT_WALL_THICKNESS},${wallLike.justification ?? 'center'},${wallLike.supportOffset ?? 0},${(wallLike.top ?? wallLike.topProfile) ? null : (wallLike.height ?? '')},${preferredSlabId ?? ''},${maxElevation ?? ''},${levelBase},${uncappedSlabId ?? ''}`
  if (terrainRevision && memo.terrainResults?.revision !== terrainRevision)
    memo.terrainResults = { revision: terrainRevision, results: new Map() }
  const results = terrainRevision ? memo.terrainResults!.results : memo.results
  const cached = results.get(key)
  if (cached) return cached
  let support = computeWallSlabSupportUncached(
    memo,
    wallLike,
    slabs,
    levelWalls,
    preferredSlabId,
    maxElevation,
    levelBase,
    nodes,
    uncappedSlabId,
  )
  const groundWall =
    preferredSlabId === 'ground' && nodes && memo.hasBasePlate
      ? findWallByEndpoints(memo, levelWalls, wallLike.start, wallLike.end)
      : undefined
  const offset =
    (wallLike.supportOffset ?? 0) + (groundWall ? floorConstructionLift(nodes!, groundWall) : 0)
  if (offset || preferredSlabId === 'ground') {
    const raw = support
    const ground = preferredSlabId === 'ground'
    const elevation = (ground ? levelBase : raw.elevation) + offset
    const shift = (segments: readonly WallSlabSupportSegment[]) =>
      segments.map((run) => ({
        ...run,
        elevation: run.elevation + offset,
        ...(run.endElevation === undefined ? {} : { endElevation: run.endElevation + offset }),
      }))
    const baseSegments = ground ? [{ start: 0, end: 1, elevation }] : shift(raw.baseSegments)
    const wall = findWallByEndpoints(memo, levelWalls, wallLike.start, wallLike.end)
    const rooms =
      wall && memo.hasBasePlate
        ? roomFaceBases(slabs, levelWalls, nodes, memo).get(wall.id)
        : undefined
    const datum = (face: 'a' | 'b') =>
      raw.faceDatum[face].map((run) => {
        const room = rooms?.[face].find(
          (room) =>
            room.start <= (run.start + run.end) / 2 && room.end >= (run.start + run.end) / 2,
        )
        return room
          ? { ...run, elevation: room.elevation, endElevation: undefined }
          : ground
            ? { ...run, elevation, endElevation: undefined }
            : shift([run])[0]!
      })
    const faceDatum = { a: datum('a'), b: datum('b') }
    support = {
      elevation,
      electedSlabId: ground ? null : raw.electedSlabId,
      baseElevation: Math.min(
        ...baseSegments.map((run) => Math.min(run.elevation, run.endElevation ?? run.elevation)),
      ),
      baseSegments,
      faceDatum,
      faceBottom: {
        a: resolveWallFaceBottom(faceDatum.a, baseSegments, elevation),
        b: resolveWallFaceBottom(faceDatum.b, baseSegments, elevation),
      },
      ...(raw.carriedMaxBySlab ? { carriedMaxBySlab: raw.carriedMaxBySlab } : {}),
    }
  }
  if (results.size >= 512) results.clear()
  results.set(key, support)
  return support
}

type SupportBounds = { minX: number; minZ: number; maxX: number; maxZ: number }
type PartBounds = { outer: SupportBounds; holes: SupportBounds[] }
const supportBounds = new WeakMap<MultiPolygon, SupportBounds>()
const multiPolygonPartBounds = new WeakMap<MultiPolygon, PartBounds[]>()
function polygonBounds(polygon: MultiPolygon): SupportBounds {
  const cached = supportBounds.get(polygon)
  if (cached) return cached
  const bounds = { minX: Infinity, minZ: Infinity, maxX: -Infinity, maxZ: -Infinity }
  for (const part of polygon)
    for (const [x, z] of part.outer) {
      bounds.minX = Math.min(bounds.minX, x)
      bounds.maxX = Math.max(bounds.maxX, x)
      bounds.minZ = Math.min(bounds.minZ, z)
      bounds.maxZ = Math.max(bounds.maxZ, z)
    }
  supportBounds.set(polygon, bounds)
  return bounds
}
function polygonPartBounds(polygon: MultiPolygon): PartBounds[] {
  const cached = multiPolygonPartBounds.get(polygon)
  if (cached) return cached
  const parts = polygon.map(({ outer, holes }) => ({
    outer: ringBounds(outer),
    holes: holes.map((hole) => ringBounds(hole)),
  }))
  multiPolygonPartBounds.set(polygon, parts)
  return parts
}

/** A cap may run this far past the wall's faces and ends and still be its cap. */
const WALL_CAP_SLACK = 0.05

/** Whether every corner of the footprint lies on the wall body: between its faces, within its length. */
function footprintOnWallBody(
  polygon: MultiPolygon,
  center: Array<{ x: number; y: number }>,
  offsets: WallFaceOffsets,
): boolean {
  const onBody = ([px, pz]: [number, number]) => {
    let nearest = Number.POSITIVE_INFINITY
    let fits = false
    for (let i = 1; i < center.length; i++) {
      const s = center[i - 1]!,
        e = center[i]!
      const dx = e.x - s.x,
        dz = e.y - s.y
      const length = Math.hypot(dx, dz)
      if (length < 1e-9) continue
      const along = ((px - s.x) * dx + (pz - s.y) * dz) / length
      const across = ((px - s.x) * -dz + (pz - s.y) * dx) / length
      const distance = Math.hypot(
        Math.max(0, -along, along - length),
        Math.max(0, across - offsets.a, offsets.b - across),
      )
      if (distance < nearest) {
        nearest = distance
        fits = distance <= WALL_CAP_SLACK
      }
    }
    return fits
  }
  return polygon.every((part) => [part.outer, ...part.holes].every((ring) => ring.every(onBody)))
}

/** The height somebody gave the wall; null where its top follows something, or did. */
function authoredWallHeight(
  memo: SupportMemo,
  wallLike: WallOverlapInput,
  levelWalls: readonly WallNode[],
): number | null | undefined {
  const wall =
    (wallLike.top ?? wallLike.topProfile ?? wallLike.height) !== undefined
      ? wallLike
      : findWallByEndpoints(memo, levelWalls, wallLike.start, wallLike.end)
  return (wall?.top ?? wall?.topProfile) ? null : wall?.height
}

/**
 * Level-local Y of the wall's top when it stands at `base`: an authored height
 * above it, the lowest it can be where it follows something, else the storey
 * plane of the level the walls belong to, else the legacy default (a level
 * deriving its first height has no plane yet).
 */
function resolveWallTopAbove(
  memo: SupportMemo,
  base: number,
  wallLike: WallOverlapInput,
  levelWalls: readonly WallNode[],
  nodes?: Readonly<Record<string, AnyNode>>,
): number {
  const height = authoredWallHeight(memo, wallLike, levelWalls)
  if (height !== undefined) return base + (height ?? MIN_WALL_HEIGHT)
  const level = nodes?.[levelWalls[0]?.parentId ?? '']
  return (level?.type === 'level' ? level : undefined)?.height ?? base + DEFAULT_WALL_HEIGHT
}

function ringEdgesDelta(
  ring: ReadonlyArray<readonly [number, number]>,
  counts: Map<string, { ax: number; az: number; bx: number; bz: number; count: number }>,
  delta: number,
) {
  const n = ring.length
  if (n < 2) return
  for (let i = 0; i < n; i++) {
    const a = ring[i]!
    const b = ring[(i + 1) % n]!
    const key = `${a[0]},${a[1]}|${b[0]},${b[1]}`
    const existing = counts.get(key)
    if (existing) {
      existing.count += delta
    } else {
      counts.set(key, { ax: a[0], az: a[1], bx: b[0], bz: b[1], count: delta })
    }
  }
}

function diffMultiPolygonBounds(a: MultiPolygon, b: MultiPolygon): SupportBounds | null {
  if (a === b) return null
  const counts = new Map<
    string,
    { ax: number; az: number; bx: number; bz: number; count: number }
  >()
  for (let i = 0; i < a.length; i++) {
    const part = a[i]!
    ringEdgesDelta(part.outer, counts, 1)
    for (let h = 0; h < part.holes.length; h++) ringEdgesDelta(part.holes[h]!, counts, 1)
  }
  for (let i = 0; i < b.length; i++) {
    const part = b[i]!
    ringEdgesDelta(part.outer, counts, -1)
    for (let h = 0; h < part.holes.length; h++) ringEdgesDelta(part.holes[h]!, counts, -1)
  }
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  let any = false
  for (const edge of counts.values()) {
    if (edge.count === 0) continue
    any = true
    if (edge.ax < minX) minX = edge.ax
    if (edge.ax > maxX) maxX = edge.ax
    if (edge.bx < minX) minX = edge.bx
    if (edge.bx > maxX) maxX = edge.bx
    if (edge.az < minZ) minZ = edge.az
    if (edge.az > maxZ) maxZ = edge.az
    if (edge.bz < minZ) minZ = edge.bz
    if (edge.bz > maxZ) maxZ = edge.bz
  }
  if (!any) return null
  const pad = Math.max(ON_BOUNDARY_EPSILON, WALL_CAP_SLACK) + 1e-4
  return {
    minX: minX - pad,
    maxX: maxX + pad,
    minZ: minZ - pad,
    maxZ: maxZ + pad,
  }
}

function multiPolygonRingCount(poly: MultiPolygon): number {
  let count = poly.length
  for (let i = 0; i < poly.length; i++) count += poly[i]!.holes.length
  return count
}

function ensureMemoSlabEntries(
  memo: SupportMemo,
  slabs: readonly SlabNode[],
  levelWalls: WallNode[],
  nodes?: Readonly<Record<string, AnyNode>>,
): MemoSlabEntry[] {
  if (memo.slabEntries) return memo.slabEntries
  const entries: MemoSlabEntry[] = []
  const slabById = memo.carrySafe ? new Map<string, MemoSlabEntry>() : null
  for (let i = 0; i < slabs.length; i++) {
    const slab = slabs[i]!
    if (
      slab.support === 'open' ||
      slab.plateRole === 'platform' ||
      slab.plateRole === 'sunken' ||
      slab.polygon.length < 3
    )
      continue
    const renderedPolygon = renderedSlabPolygon(slab, slabs, levelWalls, nodes)
    if (renderedPolygon.length === 0) continue
    const bounds = polygonBounds(renderedPolygon)
    const partBounds = polygonPartBounds(renderedPolygon)
    const elevation =
      nodes && memo.hasBasePlate
        ? liftedManualSlab(nodes, slab).elevation
        : (slab.elevation ?? 0.05)
    const entry: MemoSlabEntry = {
      slab,
      renderedPolygon,
      bounds,
      partBounds,
      elevation,
      thickness: slab.thickness,
    }
    entries.push(entry)
    slabById?.set(slab.id, entry)
  }
  memo.slabEntries = entries

  if (memo.carrySafe && memo.levelId && slabById) {
    const prev = prevLevelSupport.get(memo.levelId)
    const rawByKey = new Map<string, RawWallSlabSupport>()
    memo.rawByKey = rawByKey
    if (prev && prev.hasBasePlate === memo.hasBasePlate && prev.levelHeight === memo.levelHeight) {
      const changedSlabBounds: SupportBounds[] = []
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!
        const prevEntry = prev.slabById.get(entry.slab.id)
        if (!prevEntry) {
          changedSlabBounds.push(entry.bounds)
        } else if (
          prevEntry.elevation !== entry.elevation ||
          prevEntry.thickness !== entry.thickness
        ) {
          changedSlabBounds.push(entry.bounds, prevEntry.bounds)
        } else if (prevEntry.renderedPolygon !== entry.renderedPolygon) {
          if (
            prevEntry.slab.plateRole === 'base' &&
            entry.slab.plateRole === 'base' &&
            prevEntry.slab.polygon === entry.slab.polygon &&
            prevEntry.slab.holes === entry.slab.holes
          ) {
            continue
          }
          // If parts or holes were added/removed without touching existing rings, a distant ring
          // can flip footprintOnWallBody (cap vs terrace), so invalidate the full slab bounds.
          if (
            multiPolygonRingCount(prevEntry.renderedPolygon) !==
            multiPolygonRingCount(entry.renderedPolygon)
          ) {
            changedSlabBounds.push(entry.bounds, prevEntry.bounds)
          } else {
            const diff = diffMultiPolygonBounds(prevEntry.renderedPolygon, entry.renderedPolygon)
            if (diff) changedSlabBounds.push(diff)
          }
        }
      }
      for (const [slabId, prevEntry] of prev.slabById) {
        if (!slabById.has(slabId)) changedSlabBounds.push(prevEntry.bounds)
      }
      memo.carrySource = { rawByKey: prev.rawByKey, changedSlabBounds }
      // Preserve unaffected wall entries across partial probes (e.g. move-plan checks on 1-3 walls)
      // so a subsequent full level query still carries over every untouched wall.
      if (prev.rawByKey.size > 0) {
        if (changedSlabBounds.length === 0) {
          for (const [k, raw] of prev.rawByKey) rawByKey.set(k, raw)
        } else {
          for (const [k, raw] of prev.rawByKey) {
            const band = raw.band
            let hit = false
            for (let i = 0; i < changedSlabBounds.length; i++) {
              const b = changedSlabBounds[i]!
              if (
                b.minX <= band.maxX &&
                b.maxX >= band.minX &&
                b.minZ <= band.maxZ &&
                b.maxZ >= band.minZ
              ) {
                hit = true
                break
              }
            }
            if (!hit) rawByKey.set(k, raw)
          }
        }
      }
    }
    prevLevelSupport.set(memo.levelId, {
      hasBasePlate: memo.hasBasePlate,
      levelHeight: memo.levelHeight,
      slabById,
      rawByKey,
    })
    if (prevLevelSupport.size > 64) {
      prevLevelSupport.delete(prevLevelSupport.keys().next().value!)
    }
  }
  return entries
}

function wrapRawWallSlabSupport(
  raw: RawWallSlabSupport,
  memo: SupportMemo,
  wallLike: WallOverlapInput,
  slabs: readonly SlabNode[],
  levelWalls: WallNode[],
  levelBase: number,
  nodes?: Readonly<Record<string, AnyNode>>,
): WallSlabSupport {
  const { start, end, curveOffset = 0 } = wallLike
  const { wallLength, elevation, electedSlabId, baseElevation, baseSegments } = raw
  const faceDatum: WallSlabSupport['faceDatum'] = {
    a: raw.rawFaceDatumA,
    b: raw.rawFaceDatumB,
  }
  let resolvedFaceDatum: WallSlabSupport['faceDatum'] | undefined
  const resolveFaceDatum = () => {
    const wall = findWallByEndpoints(memo, levelWalls, start, end, {
      curveOffset,
      justification: wallLike.justification,
    })
    const roomBases = wall ? roomFaceBases(slabs, levelWalls, nodes, memo).get(wall.id) : undefined
    if (roomBases)
      for (const face of ['a', 'b'] as const) {
        const spans = roomBases[face]
        const electedSegments = faceDatum[face]
        // Fast path for flat single-room wall faces on levels with a base plate.
        if (
          memo.hasBasePlate &&
          electedSegments.length === 1 &&
          spans.length <= 1 &&
          electedSegments[0]!.start === 0 &&
          electedSegments[0]!.end === 1 &&
          electedSegments[0]!.endElevation === undefined &&
          (spans.length === 0 || (spans[0]!.start <= 1e-7 && spans[0]!.end >= 1 - 1e-7))
        ) {
          const elev = spans.length === 1 ? spans[0]!.elevation : electedSegments[0]!.elevation
          if (elev === electedSegments[0]!.elevation) continue
          faceDatum[face] = [{ start: 0, end: 1, elevation: elev }]
          continue
        }
        const cuts = [
          ...new Set([
            0,
            1,
            ...faceDatum[face].flatMap((segment) => [segment.start, segment.end]),
            ...spans.flatMap((segment) => [segment.start, segment.end]),
            ...roomBases[face === 'a' ? 'b' : 'a'].flatMap((segment) => [
              segment.start,
              segment.end,
            ]),
          ]),
        ].sort((a, b) => a - b)
        const result: WallSlabSupportSegment[] = []
        for (let i = 1; i < cuts.length; i++) {
          const start = cuts[i - 1]!,
            end = cuts[i]!,
            mid = (start + end) / 2
          const room = spans.find((span) => span.start <= mid && mid < span.end)
          const elected = faceDatum[face].find((span) => span.start <= mid && mid < span.end)
          if (!elected) continue
          const opposite = roomBases[face === 'a' ? 'b' : 'a'].find(
            (span) => span.start <= mid && mid < span.end,
          )
          const groundAt = (t: number) => {
            const frame = getWallCurveFrameAt(wall!, t)
            const offset = getWallFaceOffsets(wall!)[face]
            const x = frame.point.x + frame.normal.x * offset
            const z = frame.point.y + frame.normal.y * offset
            if (memo.baseAt) return memo.baseAt(x, z)
            return nodes && wall!.parentId && nodes[wall!.parentId]
              ? levelBaseElevationAt(nodes, wall!.parentId, x, z)
              : levelBase
          }
          // Raised and sunken rooms never carry their exterior face with them.
          // A flush floor follows depressed terrain only when explicitly opted in.
          const count = Math.max(1, Math.ceil(((end - start) * wallLength) / 0.25))
          const ground =
            !memo.hasBasePlate &&
            !room &&
            opposite &&
            (opposite.elevation - opposite.thickness > 1e-4 || opposite.elevation < -1e-4)
              ? Array.from({ length: count + 1 }, (_, i) =>
                  groundAt(start + ((end - start) * i) / count),
                )
              : []
          if (ground.length) {
            for (let j = 0; j < count; j++) {
              const from = start + ((end - start) * j) / count
              const to = start + ((end - start) * (j + 1)) / count
              const elevation = ground[j]!,
                endElevation = ground[j + 1]!
              if (Math.abs(elevation - endElevation) < 1e-6)
                appendBaseSegment(result, from, to, elevation)
              else {
                const previous = result.at(-1)
                if (
                  previous?.endElevation !== undefined &&
                  Math.abs(previous.endElevation - elevation) < 1e-6 &&
                  Math.abs(
                    (previous.endElevation - previous.elevation) / (previous.end - previous.start) -
                      (endElevation - elevation) / (to - from),
                  ) < 1e-6
                ) {
                  previous.end = to
                  previous.endElevation = endElevation
                } else result.push({ start: from, end: to, elevation, endElevation })
              }
            }
          } else
            appendBaseSegment(
              result,
              start,
              end,
              memo.hasBasePlate
                ? (room?.elevation ?? elected.elevation)
                : Math.min(room?.elevation ?? elected.elevation, elected.elevation),
            )
        }
        faceDatum[face] = result
      }
    return faceDatum
  }
  let faceBottom: WallSlabSupport['faceBottom'] | undefined
  const datum = () => (resolvedFaceDatum ??= resolveFaceDatum())
  const bottom = (segments: WallSlabSupportSegment[]) =>
    resolveWallFaceBottom(segments, baseSegments, elevation)
  return Object.defineProperties(
    {
      elevation,
      electedSlabId,
      baseElevation,
      baseSegments,
      ...(raw.carriedMaxBySlab ? { carriedMaxBySlab: raw.carriedMaxBySlab } : {}),
    },
    {
      faceDatum: { get: datum },
      faceBottom: { get: () => (faceBottom ??= { a: bottom(datum().a), b: bottom(datum().b) }) },
    },
  ) as WallSlabSupport
}

function computeWallSlabSupportUncached(
  memo: SupportMemo,
  wallLike: WallOverlapInput,
  slabs: readonly SlabNode[],
  levelWalls: WallNode[],
  preferredSlabId?: string | null,
  maxElevation?: number | null,
  levelBase = 0,
  nodes?: Readonly<Record<string, AnyNode>>,
  uncappedSlabId?: string,
): WallSlabSupport {
  const slabEntries = ensureMemoSlabEntries(memo, slabs, levelWalls, nodes)

  let rawKey: string | undefined
  if (memo.rawByKey) {
    const resolvedHeight = authoredWallHeight(memo, wallLike, levelWalls)
    rawKey = `${wallLike.start[0]},${wallLike.start[1]},${wallLike.end[0]},${wallLike.end[1]},${wallLike.curveOffset ?? 0},${wallLike.thickness ?? DEFAULT_WALL_THICKNESS},${wallLike.justification ?? 'center'},${resolvedHeight === undefined ? '' : resolvedHeight},${preferredSlabId ?? ''},${maxElevation ?? ''},${levelBase},${uncappedSlabId ?? ''}`
    const prevRaw = memo.carrySource?.rawByKey.get(rawKey)
    if (prevRaw) {
      const changed = memo.carrySource!.changedSlabBounds
      const band = prevRaw.band
      let affected = false
      for (let i = 0; i < changed.length; i++) {
        const b = changed[i]!
        if (
          b.minX <= band.maxX &&
          b.maxX >= band.minX &&
          b.minZ <= band.maxZ &&
          b.maxZ >= band.minZ
        ) {
          affected = true
          break
        }
      }
      if (!affected) {
        slabSupportMetrics.carriedRawCount += 1
        memo.rawByKey.set(rawKey, prevRaw)
        return wrapRawWallSlabSupport(prevRaw, memo, wallLike, slabs, levelWalls, levelBase, nodes)
      }
    }
  }
  slabSupportMetrics.recomputedRawCount += 1

  const { start, end, curveOffset = 0 } = wallLike
  const polylines = wallTestPolylines(start, end, curveOffset, wallLike)
  const polylineLengths = polylines.map(polylineLength)
  const wallLength = polylineLengths[0]!
  if (wallLength < 1e-9) {
    return {
      elevation: levelBase,
      electedSlabId: null,
      baseElevation: levelBase,
      baseSegments: [],
      faceDatum: { a: [], b: [] },
      faceBottom: { a: [], b: [] },
    }
  }

  let bandMinX = Infinity
  let bandMaxX = -Infinity
  let bandMinZ = Infinity
  let bandMaxZ = -Infinity
  for (let i = 0; i < polylines.length; i++) {
    const line = polylines[i]!
    for (let j = 0; j < line.length; j++) {
      const pt = line[j]!
      if (pt.x < bandMinX) bandMinX = pt.x
      if (pt.x > bandMaxX) bandMaxX = pt.x
      if (pt.y < bandMinZ) bandMinZ = pt.y
      if (pt.y > bandMaxZ) bandMaxZ = pt.y
    }
  }
  const band = {
    minX: bandMinX - ON_BOUNDARY_EPSILON,
    maxX: bandMaxX + ON_BOUNDARY_EPSILON,
    minZ: bandMinZ - ON_BOUNDARY_EPSILON,
    maxZ: bandMaxZ + ON_BOUNDARY_EPSILON,
  }
  const minSupport = Math.max(1e-3, Math.min(WALL_SLAB_MIN_OVERLAP, wallLength * 0.5))

  type ElevationGroup = {
    elevation: number
    slabIds: string[]
    perPolyline: LengthInterval[][]
  }
  const groups: ElevationGroup[] = []
  let preferredElevation: number | null = null
  let preferredElectedSlabId: string | null = null

  type Candidate = {
    slab: SlabNode
    effectiveSlab: SlabNode
    elevation: number
    perPolyline: LengthInterval[][]
    polygon: MultiPolygon
  }
  const hasBasePlate = Boolean(nodes && slabs.some((s) => s.plateRole === 'base'))
  const candidates: Candidate[] = []
  for (let s = 0; s < slabEntries.length; s++) {
    const entry = slabEntries[s]!
    const { slab, renderedPolygon, bounds, partBounds } = entry
    if (
      bounds.minX > band.maxX ||
      bounds.maxX < band.minX ||
      bounds.minZ > band.maxZ ||
      bounds.maxZ < band.minZ
    )
      continue

    let supported = 0
    const perPolyline = polylines.map((line) => {
      const allCovered: LengthInterval[] = []
      for (let p = 0; p < renderedPolygon.length; p++) {
        const { outer, holes } = renderedPolygon[p]!
        const pb = partBounds[p]!
        if (
          pb.outer.minX > band.maxX ||
          pb.outer.maxX < band.minX ||
          pb.outer.minZ > band.maxZ ||
          pb.outer.maxZ < band.minZ
        )
          continue
        let covered = polylineInsideIntervals(line, outer, true, pb.outer)
        for (let h = 0; h < holes.length; h++) {
          if (covered.length === 0) break
          const hole = holes[h]!
          if (hole.length < 3) continue
          const hb = pb.holes[h]!
          if (
            hb.minX > band.maxX ||
            hb.maxX < band.minX ||
            hb.minZ > band.maxZ ||
            hb.maxZ < band.minZ
          )
            continue
          covered = subtractIntervals(covered, polylineInsideIntervals(line, hole, false, hb))
        }
        for (let c = 0; c < covered.length; c++) allCovered.push(covered[c]!)
      }
      const intervals = mergeIntervals(allCovered)
      supported = Math.max(supported, intervalsLength(intervals))
      return intervals
    })
    if (supported < minSupport) continue

    const effectiveSlab = memo.hasBasePlate && nodes ? liftedManualSlab(nodes, slab) : slab
    const elevation = effectiveSlab.elevation ?? 0.05
    candidates.push({ slab, effectiveSlab, elevation, perPolyline, polygon: renderedPolygon })
  }

  // A slab lying on the wall body with its underside at the wall's own top is
  // a cap the wall carries (an importer's 12 mm "wall caps"), never a support.
  // The top is measured from the lowest candidate, since the base being
  // elected cannot decide it. A floor or terrace reaching past the wall keeps
  // carrying it however short the wall, and an explicit host is the user's choice.
  const floor = Math.min(levelBase, ...candidates.map((candidate) => candidate.elevation))
  const wallTop = resolveWallTopAbove(memo, floor, wallLike, levelWalls, nodes)
  const offsets = getWallFaceOffsets({
    ...wallLike,
    thickness: Math.max(wallLike.thickness ?? DEFAULT_WALL_THICKNESS, 0),
  })
  const activeCandidates = candidates.filter(
    ({ slab, effectiveSlab, elevation, polygon, perPolyline }) => {
      if (slab.id === preferredSlabId || slab.id === uncappedSlabId) return true
      let minOverlapElevation = elevation
      if (hasSlabSlope(effectiveSlab)) {
        const plane = getSlabSlopePlane(effectiveSlab)
        let sampledMin = Number.POSITIVE_INFINITY
        for (let pi = 0; pi < perPolyline.length; pi++) {
          const line = polylines[pi]!
          for (const [startDist, endDist] of perPolyline[pi]!) {
            const p0 = polylinePointAt(line, startDist)
            const p1 = polylinePointAt(line, endDist)
            const e0 = sampleSlabSlopePlane(plane, p0.x, p0.y)
            const e1 = sampleSlabSlopePlane(plane, p1.x, p1.y)
            if (e0 < sampledMin) sampledMin = e0
            if (e1 < sampledMin) sampledMin = e1
            if (line.length > 2) {
              let acc = 0
              for (let vi = 1; vi < line.length - 1; vi++) {
                acc += Math.hypot(line[vi]!.x - line[vi - 1]!.x, line[vi]!.y - line[vi - 1]!.y)
                if (acc > startDist && acc < endDist) {
                  const ei = sampleSlabSlopePlane(plane, line[vi]!.x, line[vi]!.y)
                  if (ei < sampledMin) sampledMin = ei
                }
              }
            }
          }
        }
        if (Number.isFinite(sampledMin)) minOverlapElevation = sampledMin
      }
      return !(
        minOverlapElevation - slab.thickness >= wallTop - 1e-6 &&
        footprintOnWallBody(polygon, polylines[0]!, offsets)
      )
    },
  )

  const faceDatum: WallSlabSupport['faceDatum'] = { a: [], b: [] }
  const baseSegments: WallSlabSupportSegment[] = []
  let elevation = levelBase
  let electedSlabId: string | null = null
  let carriedMaxBySlab: Record<string, number> | undefined

  if (activeCandidates.some((candidate) => hasSlabSlope(candidate.effectiveSlab))) {
    carriedMaxBySlab = Object.create(null) as Record<string, number>
    // Sloped-slab path: sample slab plane elevations directly along wall
    // polylines and emit sloped `WallSlabSupportSegment` runs (`endElevation`)
    // so walls sitting on or crossing a ramp follow the slab surface cleanly.
    const normCandidates = activeCandidates.map((candidate) => {
      const plane = getSlabSlopePlane(candidate.effectiveSlab)
      return {
        ...candidate,
        plane,
        sloped: plane.sloped,
        normIntervals: candidate.perPolyline.map((intervals, polylineIndex) => {
          const lineLength = polylineLengths[polylineIndex]!
          if (lineLength < 1e-9) return [] as LengthInterval[]
          return intervals.map(
            ([intervalStart, intervalEnd]) =>
              [intervalStart / lineLength, intervalEnd / lineLength] as LengthInterval,
          )
        }),
      }
    })

    const rawCuts = [0, 1]
    for (const candidate of normCandidates) {
      for (const intervals of candidate.normIntervals) {
        for (const [s, e] of intervals) rawCuts.push(s, e)
      }
    }
    // Include interior vertices of curved wall polylines so each sub-interval
    // is linear in plan space.
    for (let pi = 0; pi < polylines.length; pi++) {
      const pts = polylines[pi]!
      const total = polylineLengths[pi]!
      if (pts.length <= 2 || total < 1e-9) continue
      let acc = 0
      for (let i = 1; i < pts.length - 1; i++) {
        acc += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y)
        rawCuts.push(acc / total)
      }
    }
    rawCuts.sort((a, b) => a - b)
    const coarseCuts = rawCuts.filter((v, i) => i === 0 || v - rawCuts[i - 1]! > 1e-7)

    const coversAt = (candidate: (typeof normCandidates)[number], pi: number, t: number) =>
      candidate.normIntervals[pi]?.some(([s, e]) => t >= s - 1e-7 && t <= e + 1e-7) ?? false

    const elevAt = (candidate: (typeof normCandidates)[number], pi: number, t: number) => {
      if (!candidate.sloped) return candidate.elevation
      const pt = polylinePointAt(polylines[pi]!, t * polylineLengths[pi]!)
      return sampleSlabSlopePlane(candidate.plane, pt.x, pt.y)
    }

    const linearCrossing = (
      a: number,
      b: number,
      a0: number,
      a1: number,
      b0: number,
      b1: number,
    ) => {
      const denom = a1 - a0 - (b1 - b0)
      if (Math.abs(denom) < 1e-9) return null
      const frac = (b0 - a0) / denom
      if (frac <= 1e-6 || frac >= 1 - 1e-6) return null
      return a + (b - a) * frac
    }

    type SlabCarry = {
      slabId: string
      length: number
      maxElevation: number
      flatElevation?: number
    }
    const slopedCarry = new Map<string, SlabCarry>()
    const flatCarryPools: SlabCarry[] = []
    const recordCarry = (
      slabId: string,
      sloped: boolean,
      length: number,
      maxElev: number,
      flatElev?: number,
    ) => {
      if (!sloped && flatElev !== undefined) {
        const pool = flatCarryPools.find(
          (entry) =>
            entry.flatElevation !== undefined &&
            Math.abs(entry.flatElevation - flatElev) <= WALL_SLAB_ELEVATION_POOL_EPSILON,
        )
        if (pool) {
          pool.length += length
          pool.maxElevation = Math.max(pool.maxElevation, maxElev)
          if (slabId < pool.slabId) pool.slabId = slabId
          return
        }
        flatCarryPools.push({ slabId, length, maxElevation: maxElev, flatElevation: flatElev })
        return
      }
      const existing = slopedCarry.get(slabId)
      if (existing) {
        existing.length += length
        existing.maxElevation = Math.max(existing.maxElevation, maxElev)
      } else {
        slopedCarry.set(slabId, { slabId, length, maxElevation: maxElev })
      }
    }

    let prefMaxElev = Number.NEGATIVE_INFINITY
    let prefFound = false

    const pickHighest = (
      pool: typeof normCandidates,
      pi: number,
      u: number,
      v: number,
      mid: number,
      maxElev?: number | null,
    ): {
      slabId: string
      sloped: boolean
      flatElevation: number
      e0: number
      e1: number
    } | null => {
      let best: {
        slabId: string
        sloped: boolean
        flatElevation: number
        e0: number
        e1: number
        midElev: number
      } | null = null
      for (const c of pool) {
        if (!coversAt(c, pi, mid)) continue
        const midElev = elevAt(c, pi, mid)
        if (maxElev != null && midElev > maxElev + SUPPORT_ELEVATION_EPSILON) continue
        if (
          !best ||
          midElev > best.midElev + 1e-9 ||
          (Math.abs(midElev - best.midElev) <= 1e-9 && c.slab.id < best.slabId)
        ) {
          best = {
            slabId: c.slab.id,
            sloped: c.sloped,
            flatElevation: c.elevation,
            e0: elevAt(c, pi, u),
            e1: elevAt(c, pi, v),
            midElev,
          }
        }
      }
      return best
        ? {
            slabId: best.slabId,
            sloped: best.sloped,
            flatElevation: best.flatElevation,
            e0: best.e0,
            e1: best.e1,
          }
        : null
    }

    for (let idx = 1; idx < coarseCuts.length; idx++) {
      const segA = coarseCuts[idx - 1]!
      const segB = coarseCuts[idx]!
      if (segB - segA < 1e-7) continue
      const segMid = (segA + segB) / 2

      // Sub-split at any pairwise height crossing between active candidates or levelBase.
      const subCuts = [segA, segB]
      const activeByPoly = polylines.map((_, pi) =>
        normCandidates.filter((c) => coversAt(c, pi, segMid)),
      )
      for (let pi = 0; pi < polylines.length; pi++) {
        const list = activeByPoly[pi]!
        const lines = list.map((c) => [elevAt(c, pi, segA), elevAt(c, pi, segB)] as const)
        for (let i = 0; i < lines.length; i++) {
          const [a0, a1] = lines[i]!
          const cutBase = linearCrossing(segA, segB, a0, a1, levelBase, levelBase)
          if (cutBase !== null) subCuts.push(cutBase)
          if (maxElevation != null) {
            const cutCap = linearCrossing(segA, segB, a0, a1, maxElevation, maxElevation)
            if (cutCap !== null) subCuts.push(cutCap)
          }
          for (let j = i + 1; j < lines.length; j++) {
            const [b0, b1] = lines[j]!
            const cut = linearCrossing(segA, segB, a0, a1, b0, b1)
            if (cut !== null) subCuts.push(cut)
          }
        }
      }
      if (polylines.length >= 3) {
        for (const l of activeByPoly[1]!) {
          const l0 = elevAt(l, 1, segA)
          const l1 = elevAt(l, 1, segB)
          for (const r of activeByPoly[2]!) {
            const r0 = elevAt(r, 2, segA)
            const r1 = elevAt(r, 2, segB)
            const cut = linearCrossing(segA, segB, l0, l1, r0, r1)
            if (cut !== null) subCuts.push(cut)
          }
        }
      }
      subCuts.sort((a, b) => a - b)
      const microCuts = subCuts.filter((v, i) => i === 0 || v - subCuts[i - 1]! > 1e-7)

      for (let m = 1; m < microCuts.length; m++) {
        const u = microCuts[m - 1]!
        const v = microCuts[m]!
        if (v - u < 1e-7) continue
        const mid = (u + v) / 2

        const center = pickHighest(normCandidates, 0, u, v, mid)
        const left = polylines.length >= 3 ? pickHighest(normCandidates, 1, u, v, mid) : null
        const right = polylines.length >= 3 ? pickHighest(normCandidates, 2, u, v, mid) : null

        let segE0: number
        let segE1: number
        let segWinnerPick: {
          slabId: string
          sloped: boolean
          flatElevation: number
        } | null = null
        if (left && right) {
          const leftMid = (left.e0 + left.e1) / 2
          const rightMid = (right.e0 + right.e1) / 2
          if (leftMid <= rightMid) {
            segE0 = left.e0
            segE1 = left.e1
            segWinnerPick = left
          } else {
            segE0 = right.e0
            segE1 = right.e1
            segWinnerPick = right
          }
        } else if (left) {
          segE0 = left.e0
          segE1 = left.e1
          segWinnerPick = left
        } else if (right) {
          segE0 = right.e0
          segE1 = right.e1
          segWinnerPick = right
        } else if (center) {
          segE0 = Math.max(center.e0, levelBase)
          segE1 = Math.max(center.e1, levelBase)
          segWinnerPick = center
        } else {
          segE0 = levelBase
          segE1 = levelBase
        }

        if (segWinnerPick) {
          const prevCarried = Object.hasOwn(carriedMaxBySlab, segWinnerPick.slabId)
            ? carriedMaxBySlab[segWinnerPick.slabId]
            : undefined
          const segHigh = Math.max(segE0, segE1)
          if (prevCarried === undefined || segHigh > prevCarried) {
            carriedMaxBySlab[segWinnerPick.slabId] = segHigh
          }
        }

        appendSlopedBaseSegment(faceDatum.a, u, v, left ? left.e0 : segE0, left ? left.e1 : segE1)
        appendSlopedBaseSegment(
          faceDatum.b,
          u,
          v,
          right ? right.e0 : segE0,
          right ? right.e1 : segE1,
        )
        appendSlopedBaseSegment(baseSegments, u, v, segE0, segE1)

        if (preferredSlabId != null) {
          const pref = normCandidates.find((c) => c.slab.id === preferredSlabId)
          if (pref) {
            const coversLeft = polylines.length >= 3 && coversAt(pref, 1, mid)
            const coversRight = polylines.length >= 3 && coversAt(pref, 2, mid)
            if (coversLeft && coversRight) {
              const l0 = elevAt(pref, 1, u)
              const l1 = elevAt(pref, 1, v)
              const r0 = elevAt(pref, 2, u)
              const r1 = elevAt(pref, 2, v)
              const segPrefHigh =
                (l0 + l1) / 2 <= (r0 + r1) / 2 ? Math.max(l0, l1) : Math.max(r0, r1)
              prefFound = true
              prefMaxElev = Math.max(prefMaxElev, segPrefHigh)
            } else if (coversLeft) {
              prefFound = true
              prefMaxElev = Math.max(prefMaxElev, elevAt(pref, 1, u), elevAt(pref, 1, v))
            } else if (coversRight) {
              prefFound = true
              prefMaxElev = Math.max(prefMaxElev, elevAt(pref, 2, u), elevAt(pref, 2, v))
            } else if (coversAt(pref, 0, mid)) {
              prefFound = true
              prefMaxElev = Math.max(prefMaxElev, elevAt(pref, 0, u), elevAt(pref, 0, v))
            }
          }
        }

        if (maxElevation == null) {
          if (segWinnerPick) {
            recordCarry(
              segWinnerPick.slabId,
              segWinnerPick.sloped,
              v - u,
              Math.max(segE0, segE1),
              segWinnerPick.flatElevation,
            )
          }
        } else {
          const eCenter = pickHighest(normCandidates, 0, u, v, mid, maxElevation)
          const eLeft =
            polylines.length >= 3 ? pickHighest(normCandidates, 1, u, v, mid, maxElevation) : null
          const eRight =
            polylines.length >= 3 ? pickHighest(normCandidates, 2, u, v, mid, maxElevation) : null
          if (eLeft && eRight) {
            const pick = (eLeft.e0 + eLeft.e1) / 2 <= (eRight.e0 + eRight.e1) / 2 ? eLeft : eRight
            recordCarry(
              pick.slabId,
              pick.sloped,
              v - u,
              Math.max(pick.e0, pick.e1),
              pick.flatElevation,
            )
          } else if (eLeft) {
            recordCarry(
              eLeft.slabId,
              eLeft.sloped,
              v - u,
              Math.max(eLeft.e0, eLeft.e1),
              eLeft.flatElevation,
            )
          } else if (eRight) {
            recordCarry(
              eRight.slabId,
              eRight.sloped,
              v - u,
              Math.max(eRight.e0, eRight.e1),
              eRight.flatElevation,
            )
          } else if (eCenter) {
            recordCarry(
              eCenter.slabId,
              eCenter.sloped,
              v - u,
              Math.max(eCenter.e0, eCenter.e1, levelBase),
              eCenter.flatElevation,
            )
          }
        }
      }
    }

    if (prefFound && preferredSlabId != null) {
      electedSlabId = preferredSlabId
      elevation = prefMaxElev
    } else {
      let majority: SlabCarry | null = null
      let best: SlabCarry | null = null
      for (const carry of [...flatCarryPools, ...slopedCarry.values()]) {
        if (carry.length >= WALL_SLAB_SUPPORT_MAJORITY - 1e-6) {
          if (!majority || carry.maxElevation > majority.maxElevation) majority = carry
        }
        if (
          !best ||
          carry.length > best.length + 1e-6 ||
          (Math.abs(carry.length - best.length) <= 1e-6 && carry.maxElevation > best.maxElevation)
        ) {
          best = carry
        }
      }
      const winner = majority ?? best
      if (winner) {
        electedSlabId = winner.slabId
        elevation = winner.maxElevation
      } else {
        electedSlabId = null
        elevation = levelBase
      }
    }
  } else {
    for (const { slab, elevation: candElevation, perPolyline } of activeCandidates) {
      if (preferredSlabId != null && slab.id === preferredSlabId) {
        preferredElevation = candElevation
        preferredElectedSlabId = slab.id
      }
      let group = groups.find(
        (candidate) =>
          Math.abs(candidate.elevation - candElevation) <= WALL_SLAB_ELEVATION_POOL_EPSILON,
      )
      if (!group) {
        group = { elevation: candElevation, slabIds: [], perPolyline: polylines.map(() => []) }
        groups.push(group)
      }
      group.slabIds.push(slab.id)
      for (let i = 0; i < perPolyline.length; i++) {
        group.perPolyline[i]!.push(...perPolyline[i]!)
      }
    }

    type EvaluatedGroup = ElevationGroup & {
      mergedPerPolyline: LengthInterval[][]
    }
    const evaluatedGroups: EvaluatedGroup[] = groups.map((group) => ({
      ...group,
      mergedPerPolyline: group.perPolyline.map(mergeIntervals),
    }))

    const normalizedIntervals = (group: EvaluatedGroup, polylineIndex: number) => {
      const lineLength = polylineLengths[polylineIndex]!
      if (lineLength < 1e-9) return []
      return group.mergedPerPolyline[polylineIndex]!.map(
        ([intervalStart, intervalEnd]) =>
          [intervalStart / lineLength, intervalEnd / lineLength] as LengthInterval,
      )
    }

    const normalizedByGroup = evaluatedGroups.map((group) => ({
      elevation: group.elevation,
      perPolyline: group.mergedPerPolyline.map((_, index) => normalizedIntervals(group, index)),
    }))
    const breakpoints = [0, 1]
    for (const group of normalizedByGroup) {
      for (const intervals of group.perPolyline) {
        for (const [intervalStart, intervalEnd] of intervals) {
          breakpoints.push(intervalStart, intervalEnd)
        }
      }
    }
    breakpoints.sort((left, right) => left - right)
    const uniqueBreakpoints = breakpoints.filter(
      (value, index) => index === 0 || value - breakpoints[index - 1]! > 1e-7,
    )

    const highestAt = (groupList: typeof normalizedByGroup, polylineIndex: number, t: number) => {
      let highest = Number.NEGATIVE_INFINITY
      for (const group of groupList) {
        if (
          group.perPolyline[polylineIndex]?.some(
            ([intervalStart, intervalEnd]) => t >= intervalStart - 1e-7 && t <= intervalEnd + 1e-7,
          )
        ) {
          highest = Math.max(highest, group.elevation)
        }
      }
      return highest
    }

    // The pointer cap filters the ELECTION's carrying profile, not the base
    // profile: with a deck capped away, the floor that also carries the wall
    // must still win (geometry fill-down stays uncapped).
    const electableNormalizedGroups =
      maxElevation == null
        ? normalizedByGroup
        : normalizedByGroup.filter(
            (group) => group.elevation <= maxElevation + SUPPORT_ELEVATION_EPSILON,
          )

    type CarryCandidate = { elevation: number; length: number }
    const carryCandidates: CarryCandidate[] = []
    const accumulateCarry = (candElevation: number, length: number) => {
      let candidate = carryCandidates.find(
        (existing) =>
          Math.abs(existing.elevation - candElevation) <= WALL_SLAB_ELEVATION_POOL_EPSILON,
      )
      if (!candidate) {
        candidate = { elevation: candElevation, length: 0 }
        carryCandidates.push(candidate)
      }
      candidate.length += length
    }
    for (let index = 1; index < uniqueBreakpoints.length; index++) {
      const segStart = uniqueBreakpoints[index - 1]!
      const segEnd = uniqueBreakpoints[index]!
      if (segEnd - segStart < 1e-7) continue
      const midpoint = (segStart + segEnd) / 2
      const centerElevation = highestAt(normalizedByGroup, 0, midpoint)
      const leftElevation =
        polylines.length >= 3 ? highestAt(normalizedByGroup, 1, midpoint) : Number.NEGATIVE_INFINITY
      const rightElevation =
        polylines.length >= 3 ? highestAt(normalizedByGroup, 2, midpoint) : Number.NEGATIVE_INFINITY
      const faceElevations = [leftElevation, rightElevation].filter(Number.isFinite)
      const segmentElevation =
        faceElevations.length > 0
          ? Math.min(...faceElevations)
          : Math.max(centerElevation, levelBase)

      for (const [face, value] of [
        ['a', leftElevation],
        ['b', rightElevation],
      ] as const) {
        appendBaseSegment(
          faceDatum[face],
          segStart,
          segEnd,
          Number.isFinite(value) ? value : segmentElevation,
        )
      }

      if (electableNormalizedGroups === normalizedByGroup) {
        if (faceElevations.length > 0 || Number.isFinite(centerElevation)) {
          accumulateCarry(segmentElevation, segEnd - segStart)
        }
      } else {
        const electCenter = highestAt(electableNormalizedGroups, 0, midpoint)
        const electLeft =
          polylines.length >= 3
            ? highestAt(electableNormalizedGroups, 1, midpoint)
            : Number.NEGATIVE_INFINITY
        const electRight =
          polylines.length >= 3
            ? highestAt(electableNormalizedGroups, 2, midpoint)
            : Number.NEGATIVE_INFINITY
        const electFaces = [electLeft, electRight].filter(Number.isFinite)
        if (electFaces.length > 0 || Number.isFinite(electCenter)) {
          accumulateCarry(
            electFaces.length > 0 ? Math.min(...electFaces) : Math.max(electCenter, levelBase),
            segEnd - segStart,
          )
        }
      }

      const previous = baseSegments[baseSegments.length - 1]
      if (
        previous &&
        Math.abs(previous.elevation - segmentElevation) <= WALL_SLAB_ELEVATION_POOL_EPSILON
      ) {
        previous.end = segEnd
      } else {
        baseSegments.push({ start: segStart, end: segEnd, elevation: segmentElevation })
      }
    }

    let majorityElevation = Number.NEGATIVE_INFINITY
    let bestElevation = Number.NEGATIVE_INFINITY
    let bestCoverage = -1
    for (const candidate of carryCandidates) {
      if (candidate.length >= WALL_SLAB_SUPPORT_MAJORITY - 1e-6) {
        majorityElevation = Math.max(majorityElevation, candidate.elevation)
      }
      if (
        candidate.length > bestCoverage + 1e-6 ||
        (Math.abs(candidate.length - bestCoverage) <= 1e-6 && candidate.elevation > bestElevation)
      ) {
        bestCoverage = candidate.length
        bestElevation = candidate.elevation
      }
    }

    elevation =
      preferredElevation === null
        ? majorityElevation === Number.NEGATIVE_INFINITY
          ? bestElevation === Number.NEGATIVE_INFINITY
            ? levelBase
            : bestElevation
          : majorityElevation
        : preferredElevation
    electedSlabId =
      preferredElectedSlabId ??
      evaluatedGroups
        .filter(
          (group) =>
            maxElevation == null || group.elevation <= maxElevation + SUPPORT_ELEVATION_EPSILON,
        )
        .find((group) => Math.abs(group.elevation - elevation) <= WALL_SLAB_ELEVATION_POOL_EPSILON)
        ?.slabIds.slice()
        .sort()[0] ??
      null
  }

  if (baseSegments.length === 0) baseSegments.push({ start: 0, end: 1, elevation })
  const baseElevation = Math.min(
    ...baseSegments.map((segment) =>
      Math.min(segment.elevation, segment.endElevation ?? segment.elevation),
    ),
  )
  const raw: RawWallSlabSupport = {
    band,
    wallLength,
    elevation,
    electedSlabId,
    baseElevation,
    baseSegments,
    rawFaceDatumA: faceDatum.a,
    rawFaceDatumB: faceDatum.b,
    ...(carriedMaxBySlab ? { carriedMaxBySlab } : {}),
  }
  if (rawKey && memo.rawByKey) {
    if (memo.rawByKey.size >= 1024) memo.rawByKey.clear()
    memo.rawByKey.set(rawKey, raw)
  }
  return wrapRawWallSlabSupport(raw, memo, wallLike, slabs, levelWalls, levelBase, nodes)
}

export function computeWallSlabElevation(
  wallLike: WallOverlapInput,
  slabs: readonly SlabNode[],
  levelWalls: WallNode[],
  nodes?: Readonly<Record<string, AnyNode>>,
): number {
  return computeWallSlabSupport(wallLike, slabs, levelWalls, undefined, undefined, 0, nodes)
    .elevation
}

export function resolveWallFaceBottom(
  datums: readonly WallSlabSupportSegment[],
  support: readonly WallSlabSupportSegment[],
  fallback: number,
): WallSlabSupportSegment[] {
  const at = (run: WallSlabSupportSegment, t: number) =>
    run.elevation +
    ((t - run.start) / (run.end - run.start)) *
      ((run.endElevation ?? run.elevation) - run.elevation)
  const cuts = [...new Set([...datums, ...support].flatMap((run) => [run.start, run.end]))].sort(
    (a, b) => a - b,
  )
  const result: WallSlabSupportSegment[] = []
  for (let i = 1; i < cuts.length; i++) {
    const start = cuts[i - 1]!,
      end = cuts[i]!,
      mid = (start + end) / 2
    const datum = datums.find((run) => run.start <= mid && run.end >= mid)
    if (!datum) continue
    const carrier = support.find((run) => run.start <= mid && run.end >= mid)
    const d0 = at(datum, start),
      d1 = at(datum, end),
      w0 = carrier ? at(carrier, start) : fallback,
      w1 = carrier ? at(carrier, end) : fallback
    const crossing =
      (d0 - w0) * (d1 - w1) < 0
        ? start + ((end - start) * (w0 - d0)) / (d1 - d0 - w1 + w0)
        : undefined
    const pieces = crossing === undefined ? [start, end] : [start, crossing, end]
    for (let j = 1; j < pieces.length; j++) {
      const from = pieces[j - 1]!,
        to = pieces[j]!
      const height = (t: number) => Math.min(at(datum, t), carrier ? at(carrier, t) : fallback)
      const elevation = height(from),
        endElevation = height(to)
      result.push({
        start: from,
        end: to,
        elevation,
        ...(Math.abs(elevation - endElevation) < 1e-9 ? {} : { endElevation }),
      })
    }
  }
  return result
}
