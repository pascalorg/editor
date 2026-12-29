import { floorConstructionLift, liftedManualSlab } from '../../lib/floor-construction-lift'
import { floorRoomFaces, roomPolygonKey } from '../../lib/floor-room-faces'
import { connectedHouseFootprint } from '../../lib/house-footprint'
import { area, intersection, type MultiPolygon, union } from '../../lib/polygon-boolean'
import { storedRoomFloorElevation } from '../../lib/room-floor-elevation'
import {
  getRenderableSlabPolygon,
  prepareSlabPolygonContext,
  scopeSlabPolygonContext,
  slabPolygonContextChanges,
} from '../../lib/slab-polygon'
import { levelBaseElevationAt } from '../../lib/terrain-support-query'
import { resolveSiteTerrainVersion } from '../../lib/terrain-version'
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
  asFractions,
  fillBaseOverVoid,
  floorlessRooms,
  intervalsLength,
  type LengthInterval,
  mergeIntervals,
  standsOnLowerStorey,
  subtractIntervals,
  type WallSupport,
} from './wall-void-fill'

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
  const bound = storeyHeight - MIN_WALL_HEIGHT
  if (proposedElevation <= bound) return { elevation: proposedElevation, clamped: false }
  if (slab.polygon.length < 3) return { elevation: proposedElevation, clamped: false }

  // Probed just past the bound: a wall electing the slab there elects it at any
  // height above, whereas a slab past the storey plane reads as resting on the
  // wall — the state this clamp exists to prevent.
  const probed = Math.min(proposedElevation, bound + MIN_WALL_HEIGHT / 2)
  const substituted = levelSlabs.some((candidate) => candidate.id === slab.id)
    ? levelSlabs.map((candidate) =>
        candidate.id === slab.id ? { ...candidate, elevation: probed } : candidate,
      )
    : [...levelSlabs, { ...slab, elevation: probed }]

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
    )
    if (Math.abs(support.elevation - probed) <= WALL_SLAB_ELEVATION_POOL_EPSILON) {
      return { elevation: bound, clamped: true }
    }
  }

  return { elevation: proposedElevation, clamped: false }
}

/**
 * Static upper bound for a slab-elevation drag: probe the election with
 * the slab raised above every sibling and the storey plane. If any
 * plane-bound wall would elect it there, the drag may not pass
 * `storeyHeight - MIN_WALL_HEIGHT`; otherwise it is unbounded above.
 */
export function getSlabElevationUpperBound(
  slab: SlabNode,
  levelWalls: WallNode[],
  levelSlabs: readonly SlabNode[],
  storeyHeight: number,
  nodes?: Readonly<Record<string, AnyNode>>,
): number {
  const probe =
    Math.max(storeyHeight, ...levelSlabs.map((candidate) => candidate.elevation ?? 0.05)) + 1
  return clampSlabElevationForWalls(probe, slab, levelWalls, levelSlabs, storeyHeight, nodes)
    .clamped
    ? storeyHeight - MIN_WALL_HEIGHT
    : Number.POSITIVE_INFINITY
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
    const minX = ax < bx ? ax : bx
    const maxX = ax > bx ? ax : bx
    if (px >= minX - ON_BOUNDARY_EPSILON && px <= maxX + ON_BOUNDARY_EPSILON) {
      const minZ = az < bz ? az : bz
      const maxZ = az > bz ? az : bz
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

/** Single-pass boundary + interior classification equivalent to pointOnPolygonBoundary ? includeBoundary : pointInPolygon. */
function classifyPointInPolygon(
  px: number,
  pz: number,
  polygon: Array<[number, number]>,
  includeBoundary: boolean,
): boolean {
  const n = polygon.length
  if (n === 0) return false
  let inside = false
  let prev = polygon[n - 1]!
  let ax = prev[0]
  let az = prev[1]
  for (let i = 0; i < n; i++) {
    const curr = polygon[i]!
    const bx = curr[0]
    const bz = curr[1]
    const minX = ax < bx ? ax : bx
    const maxX = ax > bx ? ax : bx
    if (px >= minX - ON_BOUNDARY_EPSILON && px <= maxX + ON_BOUNDARY_EPSILON) {
      const minZ = az < bz ? az : bz
      const maxZ = az > bz ? az : bz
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
        if (distSq <= ON_BOUNDARY_EPSILON_SQ) return includeBoundary
      }
    }
    if (bz > pz !== az > pz && px < ((ax - bx) * (pz - bz)) / (az - bz) + bx) {
      inside = !inside
    }
    ax = bx
    az = bz
  }
  return n >= 3 && inside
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

  const segMinX = (ax < bx ? ax : bx) - ON_BOUNDARY_EPSILON
  const segMaxX = (ax > bx ? ax : bx) + ON_BOUNDARY_EPSILON
  const segMinZ = (az < bz ? az : bz) - ON_BOUNDARY_EPSILON
  const segMaxZ = (az > bz ? az : bz) + ON_BOUNDARY_EPSILON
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
    if (classifyPointInPolygon(mx, mz, polygon, includeBoundary)) inside.push([t0, t1])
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
  partsBySlabId: Map<string, SlabNode[]>
  prepared: ReturnType<typeof prepareSlabPolygonContext>
}

let polygonMemoSlabs: readonly SlabNode[] | null = null
let polygonMemoWalls: readonly WallNode[] | null = null
let polygonMemoNodes: Readonly<Record<string, AnyNode>> | undefined
const polygonSets = new Map<string, PolygonState>()
const lastPolygonStateByLevel = new Map<string, PolygonState>()
let polygonMemo = new Map<string, MultiPolygon>()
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
    partsBySlabId,
    prepared: nextPrepared,
  }
  polygonMemo = nextPolygons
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

/**
 * A base plate's footprint with the floorless wings that stand with its house, where Terrain v2
 * lifts them together. Only support reaches this far, never the drawn plate or a sibling's height.
 */
function withFloorlessWings(
  slab: SlabNode,
  slabs: readonly SlabNode[],
  plate: MultiPolygon,
  nodes?: Readonly<Record<string, AnyNode>>,
): MultiPolygon {
  if (!nodes || slab.plateRole !== 'base' || !slab.parentId) return plate
  const floorless = roomsOf(nodes, slab.parentId).filter((room) => room.hasFloor === false)
  if (!floorless.length || resolveSiteTerrainVersion(nodes) === 1) return plate
  const siblings = slabs
    .filter(
      (other) =>
        other.parentId === slab.parentId && other.plateRole === 'base' && other.support !== 'open',
    )
    .map((other) => ({ outer: other.polygon, holes: other.holes ?? [] }))
  const wings = connectedHouseFootprint(plate[0]!, floorless, siblings).floorlessRooms
  return wings.length
    ? union([...plate, ...wings.map((room) => ({ outer: room.polygon, holes: room.holes ?? [] }))])
    : plate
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

type RoomFaceBases = Record<'a' | 'b', Array<WallSlabSupportSegment & { thickness: number }>>

type MemoSlabEntry = {
  slab: SlabNode
  renderedPolygon: MultiPolygon
  /** The plate alone, where {@link renderedPolygon} also takes in the wings it carries. */
  plateOnly?: MultiPolygon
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
  supports: WallSupport[]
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
  /** What an upper storey's walls stand over, where it has a floorless room; else null. */
  overVoid?: { bodies: readonly MultiPolygon[]; rooms: MultiPolygon } | null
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
        ? (storedRoomFloorElevation(nodes, zone.id) ?? plate.elevation)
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
  const key = `${wallLike.start[0]},${wallLike.start[1]},${wallLike.end[0]},${wallLike.end[1]},${wallLike.curveOffset ?? 0},${wallLike.thickness ?? DEFAULT_WALL_THICKNESS},${wallLike.justification ?? 'center'},${wallLike.supportOffset ?? 0},${(wallLike.top ?? wallLike.topProfile) ? null : (wallLike.height ?? '')},${preferredSlabId ?? ''},${maxElevation ?? ''},${levelBase}`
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
      baseElevation: Math.min(...baseSegments.map((run) => run.elevation)),
      baseSegments,
      faceDatum,
      faceBottom: {
        a: resolveWallFaceBottom(faceDatum.a, baseSegments, elevation),
        b: resolveWallFaceBottom(faceDatum.b, baseSegments, elevation),
      },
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

/** The stretches of each line that lie in a polygon, near `band`. */
function coveredIntervals(
  lines: ReturnType<typeof wallTestPolylines>,
  polygon: MultiPolygon,
  partBounds: readonly PartBounds[],
  band: SupportBounds,
): LengthInterval[][] {
  const apart = (part: SupportBounds) =>
    part.minX > band.maxX || part.maxX < band.minX || part.minZ > band.maxZ || part.maxZ < band.minZ
  return lines.map((line) => {
    const allCovered: LengthInterval[] = []
    for (let p = 0; p < polygon.length; p++) {
      const { outer, holes } = polygon[p]!
      const pb = partBounds[p]!
      if (apart(pb.outer)) continue
      let covered = polylineInsideIntervals(line, outer, true, pb.outer)
      for (let h = 0; h < holes.length; h++) {
        if (covered.length === 0) break
        const hole = holes[h]!
        if (hole.length < 3 || apart(pb.holes[h]!)) continue
        covered = subtractIntervals(
          covered,
          polylineInsideIntervals(line, hole, false, pb.holes[h]!),
        )
      }
      for (let c = 0; c < covered.length; c++) allCovered.push(covered[c]!)
    }
    return mergeIntervals(allCovered)
  })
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
    const plate = renderedSlabPolygon(slab, slabs, levelWalls, nodes)
    if (plate.length === 0) continue
    const renderedPolygon = withFloorlessWings(slab, slabs, plate, nodes)
    const bounds = polygonBounds(renderedPolygon)
    const partBounds = polygonPartBounds(renderedPolygon)
    const elevation =
      nodes && memo.hasBasePlate
        ? liftedManualSlab(nodes, slab).elevation
        : (slab.elevation ?? 0.05)
    const entry: MemoSlabEntry = {
      slab,
      renderedPolygon,
      ...(renderedPolygon !== plate && { plateOnly: plate }),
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
            !prevEntry.plateOnly &&
            !entry.plateOnly &&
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

/**
 * Every slab's own body and the floorless rooms of a storey that stands on another. Null on the
 * lowest, and where every room has its floor: those fill nothing.
 */
function voidInputs(
  memo: SupportMemo,
  slabs: readonly SlabNode[],
  levelWalls: WallNode[],
  nodes?: Readonly<Record<string, AnyNode>>,
): SupportMemo['overVoid'] {
  if (memo.overVoid === undefined) {
    const rooms = standsOnLowerStorey(memo.levelId, nodes)
      ? floorlessRooms(memo.levelId, nodes)
      : []
    memo.overVoid = rooms.length
      ? {
          rooms,
          bodies: slabs
            .filter((slab) => slab.polygon.length >= 3)
            .map((slab) =>
              slab.plateRole || slab.support === 'open'
                ? [{ outer: slab.polygon, holes: slab.holes ?? [] }]
                : renderedSlabPolygon(slab, slabs, levelWalls, nodes),
            ),
        }
      : null
  }
  return memo.overVoid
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
  const { wallLength, elevation, electedSlabId } = raw
  let { baseElevation, baseSegments } = raw
  const over = baseSegments.some((segment) => segment.elevation > levelBase)
    ? voidInputs(memo, slabs, levelWalls, nodes)
    : null
  if (over) {
    const polylines = wallTestPolylines(start, end, curveOffset, wallLike)
    const lines = polylines.length >= 3 ? polylines.slice(1) : polylines
    const lengths = lines.map(polylineLength)
    const runsIn = (area: MultiPolygon) =>
      asFractions(coveredIntervals(lines, area, polygonPartBounds(area), raw.band), lengths)
    baseSegments = fillBaseOverVoid(
      baseSegments,
      levelBase,
      over.bodies.map(runsIn),
      runsIn(over.rooms),
      raw.supports,
    )
    baseElevation = Math.min(...baseSegments.map((segment) => segment.elevation))
  }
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
    { elevation, electedSlabId, baseElevation, baseSegments },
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
): WallSlabSupport {
  const slabEntries = ensureMemoSlabEntries(memo, slabs, levelWalls, nodes)

  let rawKey: string | undefined
  if (memo.rawByKey) {
    const resolvedHeight = authoredWallHeight(memo, wallLike, levelWalls)
    rawKey = `${wallLike.start[0]},${wallLike.start[1]},${wallLike.end[0]},${wallLike.end[1]},${wallLike.curveOffset ?? 0},${wallLike.thickness ?? DEFAULT_WALL_THICKNESS},${wallLike.justification ?? 'center'},${resolvedHeight === undefined ? '' : resolvedHeight},${preferredSlabId ?? ''},${maxElevation ?? ''},${levelBase}`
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
    elevation: number
    perPolyline: LengthInterval[][]
    polygon: MultiPolygon
  }
  const candidates: Candidate[] = []
  for (let s = 0; s < slabEntries.length; s++) {
    const entry = slabEntries[s]!
    const { slab, bounds, elevation } = entry
    // A wall hosted by hand stands on the plates themselves.
    const plateOnly = preferredSlabId == null ? undefined : entry.plateOnly
    const renderedPolygon = plateOnly ?? entry.renderedPolygon
    const partBounds = plateOnly ? polygonPartBounds(plateOnly) : entry.partBounds
    if (
      bounds.minX > band.maxX ||
      bounds.maxX < band.minX ||
      bounds.minZ > band.maxZ ||
      bounds.maxZ < band.minZ
    )
      continue

    let supported = 0
    const perPolyline = coveredIntervals(polylines, renderedPolygon, partBounds, band)
    for (const intervals of perPolyline) supported = Math.max(supported, intervalsLength(intervals))
    if (supported < minSupport) continue

    candidates.push({ slab, elevation, perPolyline, polygon: renderedPolygon })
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
  const supports: WallSupport[] = []
  for (const { slab, elevation, perPolyline, polygon } of candidates) {
    if (
      slab.id !== preferredSlabId &&
      elevation - slab.thickness >= wallTop - 1e-6 &&
      footprintOnWallBody(polygon, polylines[0]!, offsets)
    )
      continue
    if (preferredSlabId != null && slab.id === preferredSlabId) {
      preferredElevation = elevation
      preferredElectedSlabId = slab.id
    }
    let group = groups.find(
      (candidate) => Math.abs(candidate.elevation - elevation) <= WALL_SLAB_ELEVATION_POOL_EPSILON,
    )
    if (!group) {
      group = { elevation, slabIds: [], perPolyline: polylines.map(() => []) }
      groups.push(group)
    }
    group.slabIds.push(slab.id)
    supports.push({ slab, elevation, runs: asFractions(perPolyline, polylineLengths) })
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

  const normalizedByGroup = evaluatedGroups.map((group) => ({
    elevation: group.elevation,
    perPolyline: asFractions(group.mergedPerPolyline, polylineLengths),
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

  const faceDatum: WallSlabSupport['faceDatum'] = { a: [], b: [] }
  const baseSegments: WallSlabSupportSegment[] = []
  type CarryCandidate = { elevation: number; length: number }
  const carryCandidates: CarryCandidate[] = []
  const accumulateCarry = (elevation: number, length: number) => {
    let candidate = carryCandidates.find(
      (existing) => Math.abs(existing.elevation - elevation) <= WALL_SLAB_ELEVATION_POOL_EPSILON,
    )
    if (!candidate) {
      candidate = { elevation, length: 0 }
      carryCandidates.push(candidate)
    }
    candidate.length += length
  }
  for (let index = 1; index < uniqueBreakpoints.length; index++) {
    const start = uniqueBreakpoints[index - 1]!
    const end = uniqueBreakpoints[index]!
    if (end - start < 1e-7) continue
    const midpoint = (start + end) / 2
    const centerElevation = highestAt(normalizedByGroup, 0, midpoint)
    const leftElevation =
      polylines.length >= 3 ? highestAt(normalizedByGroup, 1, midpoint) : Number.NEGATIVE_INFINITY
    const rightElevation =
      polylines.length >= 3 ? highestAt(normalizedByGroup, 2, midpoint) : Number.NEGATIVE_INFINITY
    const faceElevations = [leftElevation, rightElevation].filter(Number.isFinite)
    const segmentElevation =
      faceElevations.length > 0 ? Math.min(...faceElevations) : Math.max(centerElevation, levelBase)

    for (const [face, value] of [
      ['a', leftElevation],
      ['b', rightElevation],
    ] as const) {
      appendBaseSegment(
        faceDatum[face],
        start,
        end,
        Number.isFinite(value) ? value : segmentElevation,
      )
    }

    if (electableNormalizedGroups === normalizedByGroup) {
      if (faceElevations.length > 0 || Number.isFinite(centerElevation)) {
        accumulateCarry(segmentElevation, end - start)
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
          end - start,
        )
      }
    }

    const previous = baseSegments[baseSegments.length - 1]
    if (
      previous &&
      Math.abs(previous.elevation - segmentElevation) <= WALL_SLAB_ELEVATION_POOL_EPSILON
    ) {
      previous.end = end
    } else {
      baseSegments.push({ start, end, elevation: segmentElevation })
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

  const elevation =
    preferredElevation === null
      ? majorityElevation === Number.NEGATIVE_INFINITY
        ? bestElevation === Number.NEGATIVE_INFINITY
          ? levelBase
          : bestElevation
        : majorityElevation
      : preferredElevation
  const electedSlabId =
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

  if (baseSegments.length === 0) baseSegments.push({ start: 0, end: 1, elevation })
  const baseElevation = Math.min(...baseSegments.map((segment) => segment.elevation))
  const raw: RawWallSlabSupport = {
    band,
    wallLength,
    elevation,
    electedSlabId,
    baseElevation,
    baseSegments,
    rawFaceDatumA: faceDatum.a,
    rawFaceDatumB: faceDatum.b,
    supports,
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
