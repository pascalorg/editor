import type { WallNode } from '../../schema'
import { getWallCurveFrameAt, isCurvedWall } from './wall-curve'
import { getWallBodyCenterOffset, getWallFaceOffsets } from './wall-frame'

// ============================================================================
// TYPES
// ============================================================================

export interface Point2D {
  x: number
  y: number
}

export interface WallMiterBoundaryPoints {
  endLeft: Point2D
  endRight: Point2D
  startLeft: Point2D
  startRight: Point2D
}

interface LineEquation {
  a: number
  b: number
  c: number // ax + by + c = 0
}

// Map of wallId -> { left?: Point2D, right?: Point2D } for each junction
// `closingPath` (left to right) closes an end through several points where one
// `closing` point can't.
export type WallIntersection = {
  left?: Point2D
  right?: Point2D
  closing?: Point2D
  closingPath?: Point2D[]
}
export type WallIntersections = Map<string, WallIntersection>

// Map of junctionKey -> WallIntersections
type JunctionData = Map<string, WallIntersections>

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

const TOLERANCE = 0.001

// Miter joints are line-line intersections, so the joint point sits a distance
// ≈ halfThickness / sin(θ) from the junction, where θ is the angle between the
// two walls. As θ → 0 (two walls nearly collinear — e.g. a room-preset preview
// dragged on top of an existing wall, or a freshly-drawn wall almost parallel
// to its neighbour) that distance runs away to infinity and the wall renders as
// an infinite spike. Cap the joint at this multiple of the wall half-thickness;
// beyond it we fall back to a square (butt) joint, exactly like the existing
// parallel-walls guard. 10× preserves every realistic corner (a 0.1 m wall keeps
// mitering down to ~11°) while bounding the pathological near-collinear case.
const MITER_LIMIT = 10

function pointToKey(p: Point2D, tolerance = TOLERANCE): string {
  const snap = 1 / tolerance
  return `${Math.round(p.x * snap)},${Math.round(p.y * snap)}`
}

function createLineFromPointAndVector(p: Point2D, v: Point2D): LineEquation {
  const a = -v.y
  const b = v.x
  const c = -(a * p.x + b * p.y)
  return { a, b, c }
}

/**
 * Checks if a point lies on a wall segment (not at its endpoints)
 */
export function pointOnWallSegment(point: Point2D, wall: WallNode, tolerance = TOLERANCE): boolean {
  const sx = wall.start[0]
  const sy = wall.start[1]
  const ex = wall.end[0]
  const ey = wall.end[1]
  const px = point.x
  const py = point.y

  // Fast AABB rejection before snapping or projecting.
  const minX = sx < ex ? sx : ex
  const maxX = sx < ex ? ex : sx
  if (px < minX - tolerance || px > maxX + tolerance) return false
  const minY = sy < ey ? sy : ey
  const maxY = sy < ey ? ey : sy
  if (py < minY - tolerance || py > maxY + tolerance) return false

  // Check if point is at endpoints (those are handled separately), matching pointToKey snapping.
  const snap = 1 / tolerance
  const pksX = Math.round(px * snap)
  const pksY = Math.round(py * snap)
  if (pksX === Math.round(sx * snap) && pksY === Math.round(sy * snap)) return false
  if (pksX === Math.round(ex * snap) && pksY === Math.round(ey * snap)) return false

  // Vector from start to end
  const vx = ex - sx
  const vy = ey - sy
  const lenSq = vx * vx + vy * vy
  if (lenSq < 1e-18) return false

  // Project point onto wall line (t is parametric position along segment)
  const t = (vx * (px - sx) + vy * (py - sy)) / lenSq

  // Check if projection is within segment (not at endpoints)
  if (t < tolerance || t > 1 - tolerance) return false

  // Check squared distance from point to line
  const dx = px - (sx + t * vx)
  const dy = py - (sy + t * vy)

  return dx * dx + dy * dy < tolerance * tolerance
}

// ============================================================================
// JUNCTION DETECTION (exactly like demo)
// ============================================================================

export interface Junction {
  connectedWalls: Array<{ wall: WallNode; endType: 'start' | 'end' | 'passthrough' }>
  meetingPoint: Point2D
}

// --- Uniform grid used to prefilter T-junction candidates --------------------
// 2 m cells: small enough that a dense imported floor spreads across many
// buckets, large enough that an ordinary room wall touches only a few.
const JUNCTION_GRID_CELL = 2.0
const JUNCTION_GRID_INV_CELL = 1 / JUNCTION_GRID_CELL
// Pack 2D cell coordinates into a safe 53-bit integer key to avoid per-cell string allocation.
const JUNCTION_GRID_KEY_STRIDE = 1048576
const JUNCTION_GRID_KEY_OFFSET = 524288
// A wall whose AABB would touch more than this many cells (a very long diagonal)
// is kept in a fallback list checked against every junction. Such walls are rare,
// and a model made only of them is a model with very few walls — where the naive
// scan was never the problem.
const JUNCTION_GRID_MAX_CELLS_PER_WALL = 64

function packCellKey(cx: number, cy: number): number {
  return (
    (cx + JUNCTION_GRID_KEY_OFFSET) * JUNCTION_GRID_KEY_STRIDE + (cy + JUNCTION_GRID_KEY_OFFSET)
  )
}

function cellKey(x: number, y: number): number {
  return packCellKey(Math.floor(x * JUNCTION_GRID_INV_CELL), Math.floor(y * JUNCTION_GRID_INV_CELL))
}

function buildJunctionGrid(walls: readonly WallNode[]): {
  grid: Map<number, WallNode[]>
  oversized: WallNode[]
} {
  const grid = new Map<number, WallNode[]>()
  const oversized: WallNode[] = []

  for (let i = 0; i < walls.length; i++) {
    const wall = walls[i]!
    // Pad by TOLERANCE so a point sitting exactly on the AABB edge still lands
    // in a covered cell.
    const sx = wall.start[0]
    const sy = wall.start[1]
    const ex = wall.end[0]
    const ey = wall.end[1]
    const minX = (sx < ex ? sx : ex) - TOLERANCE
    const maxX = (sx < ex ? ex : sx) + TOLERANCE
    const minY = (sy < ey ? sy : ey) - TOLERANCE
    const maxY = (sy < ey ? ey : sy) + TOLERANCE

    const cx0 = Math.floor(minX * JUNCTION_GRID_INV_CELL)
    const cx1 = Math.floor(maxX * JUNCTION_GRID_INV_CELL)
    const cy0 = Math.floor(minY * JUNCTION_GRID_INV_CELL)
    const cy1 = Math.floor(maxY * JUNCTION_GRID_INV_CELL)

    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > JUNCTION_GRID_MAX_CELLS_PER_WALL) {
      oversized.push(wall)
      continue
    }

    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = packCellKey(cx, cy)
        const bucket = grid.get(key)
        if (bucket) bucket.push(wall)
        else grid.set(key, [wall])
      }
    }
  }

  return { grid, oversized }
}

export function findJunctions(walls: readonly WallNode[]): Map<string, Junction> {
  const junctions = new Map<string, Junction>()

  // First pass: group walls by their endpoints
  for (let i = 0; i < walls.length; i++) {
    const wall = walls[i]!
    const startPt: Point2D = { x: wall.start[0], y: wall.start[1] }
    const endPt: Point2D = { x: wall.end[0], y: wall.end[1] }

    const keyStart = pointToKey(startPt)
    const keyEnd = pointToKey(endPt)

    let startJunction = junctions.get(keyStart)
    if (!startJunction) {
      startJunction = { meetingPoint: startPt, connectedWalls: [] }
      junctions.set(keyStart, startJunction)
    }
    startJunction.connectedWalls.push({ wall, endType: 'start' })

    let endJunction = junctions.get(keyEnd)
    if (!endJunction) {
      endJunction = { meetingPoint: endPt, connectedWalls: [] }
      junctions.set(keyEnd, endJunction)
    }
    endJunction.connectedWalls.push({ wall, endType: 'end' })
  }

  // Second pass: detect T-junctions (walls passing through junction points).
  //
  // The naive form of this pass is `for each junction: for each wall` — O(J×N).
  // On a real imported floor (1081 walls, 2047 endpoint keys) that is ~2.2M
  // pointOnWallSegment calls and measured 584 ms per findJunctions() call, which
  // WallSystem then repeats every frame while progressively rebuilding.
  //
  // A T-junction can only exist where the junction point lies ON the wall
  // segment, so it must lie inside the wall's AABB. Bucketing walls by the grid
  // cells their AABB covers therefore loses nothing: the cell containing the
  // point is always one of the cells the wall was indexed into. With the input
  // ordering restored below, the result matches the naive pass exactly; measured
  // 11 ms on the same geometry.
  const { grid, oversized } = buildJunctionGrid(walls)
  let wallOrder: Map<string, number> | null = null
  for (const junction of junctions.values()) {
    const p = junction.meetingPoint
    const cellCandidates = grid.get(cellKey(p.x, p.y))
    let passthrough: WallNode[] | null = null
    for (let b = 0; b < 2; b++) {
      const bucket = b === 0 ? cellCandidates : oversized
      if (!bucket || bucket.length === 0) continue
      for (let i = 0; i < bucket.length; i++) {
        const wall = bucket[i]!
        // Skip if wall already in this junction
        let exists = false
        for (let j = 0; j < junction.connectedWalls.length; j++) {
          if (junction.connectedWalls[j]!.wall.id === wall.id) {
            exists = true
            break
          }
        }
        if (exists) continue

        // Check if junction point lies on this wall's segment (not at endpoints)
        if (pointOnWallSegment(p, wall)) {
          if (!passthrough) passthrough = [wall]
          else passthrough.push(wall)
        }
      }
    }

    if (passthrough) {
      // Append in input order, not bucket order. Two collinear walls overlapping a
      // junction tie on angle in `calculateJunctionIntersections`, so its stable
      // sort leaves them in the order they were appended here — and an oversized
      // wall would otherwise land after a shorter collinear neighbour it precedes
      // in `walls`, picking the other wall's thickness for the miter.
      if (passthrough.length > 1) {
        if (!wallOrder) {
          wallOrder = new Map()
          for (let i = 0; i < walls.length; i++) wallOrder.set(walls[i]!.id, i)
        }
        passthrough.sort((a, b) => (wallOrder!.get(a.id) ?? 0) - (wallOrder!.get(b.id) ?? 0))
      }
      for (let i = 0; i < passthrough.length; i++) {
        junction.connectedWalls.push({ wall: passthrough[i]!, endType: 'passthrough' })
      }
    }
  }

  // Filter to only junctions with 2+ walls
  const actualJunctions = new Map<string, Junction>()
  for (const [key, junction] of junctions.entries()) {
    if (junction.connectedWalls.length >= 2) {
      actualJunctions.set(key, junction)
    }
  }

  return actualJunctions
}

function getWallDirectionFromJunction(wall: WallNode, endType: 'start' | 'end' | 'passthrough') {
  if (endType === 'passthrough') {
    return {
      x: wall.end[0] - wall.start[0],
      y: wall.end[1] - wall.start[1],
    }
  }

  if (isCurvedWall(wall)) {
    const frame = getWallCurveFrameAt(wall, endType === 'start' ? 0 : 1)
    return endType === 'start' ? frame.tangent : { x: -frame.tangent.x, y: -frame.tangent.y }
  }

  return endType === 'start'
    ? { x: wall.end[0] - wall.start[0], y: wall.end[1] - wall.start[1] }
    : { x: wall.start[0] - wall.end[0], y: wall.start[1] - wall.end[1] }
}

function getWallBoundaryFrame(wall: WallNode, endType: 'start' | 'end') {
  if (isCurvedWall(wall)) {
    const frame = getWallCurveFrameAt(wall, endType === 'start' ? 0 : 1)
    return {
      point: frame.point,
      tangent: endType === 'start' ? frame.tangent : { x: -frame.tangent.x, y: -frame.tangent.y },
      normal: frame.normal,
    }
  }

  const point =
    endType === 'start'
      ? { x: wall.start[0], y: wall.start[1] }
      : { x: wall.end[0], y: wall.end[1] }
  const direction = { x: wall.end[0] - wall.start[0], y: wall.end[1] - wall.start[1] }
  const length = Math.hypot(direction.x, direction.y)

  if (length < 1e-9) {
    return {
      point,
      tangent: { x: 1, y: 0 },
      normal: { x: 0, y: 1 },
    }
  }

  return {
    point,
    tangent:
      endType === 'start'
        ? { x: direction.x / length, y: direction.y / length }
        : { x: -direction.x / length, y: -direction.y / length },
    normal: { x: -direction.y / length, y: direction.x / length },
  }
}

// ============================================================================
// MITER CALCULATION (exactly like demo)
// ============================================================================

interface ProcessedWall {
  angle: number
  edgeA: LineEquation // Left edge
  edgeB: LineEquation // Right edge
  halfThickness: number // Used to bound the miter joint against runaway spikes
  isPassthrough: boolean // True if wall passes through junction (T-junction)
  wallId: string
  /** An outside wall: one face is outdoors (`frontSide` / `backSide`). */
  outside: boolean
  /** Unit direction out of the junction, and its left normal. */
  dir: Point2D
  normal: Point2D
  /** The body across `normal` from the meeting point: edge B at `lo`, edge A at `hi`. */
  lo: number
  hi: number
}

function isOutsideWall(wall: WallNode) {
  return wall.frontSide === 'exterior' || wall.backSide === 'exterior'
}

/** Each wall's joint with its neighbours round the junction (sorted by angle). */
function miterAdjacentWalls(
  processedWalls: ProcessedWall[],
  meetingPoint: Point2D,
): WallIntersections {
  const wallIntersections: WallIntersections = new Map()
  const n = processedWalls.length

  // Calculate intersections between adjacent walls (exactly like demo)
  for (let i = 0; i < n; i++) {
    const wall1 = processedWalls[i]!
    const wall2 = processedWalls[(i + 1) % n]!

    // Intersect left edge of wall1 with right edge of wall2
    const det = wall1.edgeA.a * wall2.edgeB.b - wall2.edgeB.a * wall1.edgeA.b

    // If lines are parallel (det ≈ 0), skip this intersection - walls will use defaults
    if (Math.abs(det) < 1e-9) {
      continue
    }

    const p = {
      x: (wall1.edgeA.b * wall2.edgeB.c - wall2.edgeB.b * wall1.edgeA.c) / det,
      y: (wall2.edgeB.a * wall1.edgeA.c - wall1.edgeA.a * wall2.edgeB.c) / det,
    }

    // Miter limit: `det` only catches walls that are *exactly* parallel. Two
    // walls meeting at a shallow angle have a small-but-nonzero `det`, so `p`
    // lands far from the junction (∝ 1/sin θ) and the wall renders as an
    // infinite spike. Reject any joint farther than MITER_LIMIT half-thicknesses
    // from the meeting point — those walls fall back to a square joint.
    const maxMiter = MITER_LIMIT * Math.max(wall1.halfThickness, wall2.halfThickness)
    const dx = p.x - meetingPoint.x
    const dy = p.y - meetingPoint.y
    if (
      !(Number.isFinite(p.x) && Number.isFinite(p.y)) ||
      dx * dx + dy * dy > maxMiter * maxMiter
    ) {
      continue
    }

    // Only assign intersection to non-passthrough walls
    // Passthrough walls don't receive junction data (their geometry doesn't change)
    if (!wall1.isPassthrough) {
      if (!wallIntersections.has(wall1.wallId)) {
        wallIntersections.set(wall1.wallId, {})
      }
      wallIntersections.get(wall1.wallId)!.left = p
    }

    if (!wall2.isPassthrough) {
      if (!wallIntersections.has(wall2.wallId)) {
        wallIntersections.set(wall2.wallId, {})
      }
      wallIntersections.get(wall2.wallId)!.right = p
    }
  }

  return wallIntersections
}

// Walls within about 15° of each other don't make an outside corner.
const CORNER_MIN_SINE = Math.sin(Math.PI / 12)
// Walls within about 1° of each other run in line.
const IN_LINE_SINE = Math.sin(Math.PI / 180)

const dot2 = (a: Point2D, b: Point2D) => a.x * b.x + a.y * b.y
const cross2 = (a: Point2D, b: Point2D) => a.x * b.y - a.y * b.x

/**
 * An outside corner keeps its own miter when a partition carries one of its
 * walls on past the corner (two outside walls at an angle, one inside wall in
 * line with one of them): the outside faces miter to the corner, the partition
 * stops square at the other outside wall's inside face, and the in-line outside
 * wall fills the corner on the partition's room side. So each room's own walls
 * cover its side of the corner, and its floor and ceiling stop at them, where a
 * three-way miter would notch the corner. Null for any other junction.
 */
function outsideCornerIntersections(
  processedWalls: ProcessedWall[],
  meetingPoint: Point2D,
): WallIntersections | null {
  if (processedWalls.length !== 3 || processedWalls.some((wall) => wall.isPassthrough)) return null
  const outside = processedWalls.filter((wall) => wall.outside)
  const inside = processedWalls.find((wall) => !wall.outside)
  if (outside.length !== 2 || !inside) return null
  const inLine = outside.find(
    (wall) =>
      Math.abs(cross2(wall.dir, inside.dir)) < IN_LINE_SINE && dot2(wall.dir, inside.dir) < 0,
  )
  const across = outside.find((wall) => wall !== inLine)
  if (!(inLine && across) || Math.abs(cross2(inLine.dir, across.dir)) < CORNER_MIN_SINE) {
    return null
  }

  const corner = miterAdjacentWalls(outside, meetingPoint)
  const inLineEnds = corner.get(inLine.wallId)
  const acrossEnds = corner.get(across.wallId)
  if (!(inLineEnds?.left && inLineEnds.right && acrossEnds?.left && acrossEnds.right)) return null

  // Of the L's two joints, the one toward the partition is its inside corner.
  const toward = (point: Point2D) =>
    dot2({ x: point.x - meetingPoint.x, y: point.y - meetingPoint.y }, inside.dir)
  // Where a line parallel to the partition, `offset` across it, meets the
  // across wall's face toward the partition.
  const face = dot2(inside.dir, across.normal) > 0 ? across.hi : across.lo
  const rate = dot2(inside.dir, across.normal)
  const onFace = (offset: number): Point2D => {
    const origin = {
      x: meetingPoint.x + inside.normal.x * offset,
      y: meetingPoint.y + inside.normal.y * offset,
    }
    const along = (face - offset * dot2(inside.normal, across.normal)) / rate
    return { x: origin.x + inside.dir.x * along, y: origin.y + inside.dir.y * along }
  }
  // The shared line's point on that face: the in-line wall fills the corner up to it.
  const heel = onFace(0)

  corner.set(inLine.wallId, {
    left: inLineEnds.left,
    right: inLineEnds.right,
    closingPath:
      toward(inLineEnds.left) > toward(inLineEnds.right)
        ? [heel, meetingPoint]
        : [meetingPoint, heel],
  })
  corner.set(
    across.wallId,
    toward(acrossEnds.left) > toward(acrossEnds.right)
      ? { left: heel, right: acrossEnds.right }
      : { left: acrossEnds.left, right: heel },
  )
  const left = onFace(inside.hi)
  const right = onFace(inside.lo)
  corner.set(inside.wallId, {
    left,
    right,
    // Square across the partition: closing through the junction would reach
    // back into the corner.
    closing: { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 },
  })
  return corner
}

export function calculateJunctionIntersections(
  junction: Junction,
  facePadding: number,
): WallIntersections {
  const { meetingPoint, connectedWalls } = junction
  const processedWalls: ProcessedWall[] = []

  for (const { wall, endType } of connectedWalls) {
    const faces = getWallFaceOffsets(wall)
    const offsets =
      facePadding === 0 ? faces : { a: faces.a + facePadding, b: faces.b - facePadding }
    const halfT = Math.max(offsets.a, -offsets.b)

    if (endType === 'passthrough') {
      // For passthrough walls (T-junctions), add both directions
      // This allows walls meeting the middle of this wall to miter against it
      const v1 = { x: wall.end[0] - wall.start[0], y: wall.end[1] - wall.start[1] }
      const v2 = { x: -v1.x, y: -v1.y }

      for (const v of [v1, v2]) {
        const L = Math.sqrt(v.x * v.x + v.y * v.y)
        if (L < 1e-9) continue

        const nUnit = { x: -v.y / L, y: v.x / L }
        const a = v === v1 ? offsets.a : -offsets.b
        const b = v === v1 ? offsets.b : -offsets.a
        const pA = { x: meetingPoint.x + nUnit.x * a, y: meetingPoint.y + nUnit.y * a }
        const pB = { x: meetingPoint.x - nUnit.x * -b, y: meetingPoint.y - nUnit.y * -b }

        const edgeA = createLineFromPointAndVector(pA, v)
        const edgeB = createLineFromPointAndVector(pB, v)
        const angle = Math.atan2(v.y, v.x)

        processedWalls.push({
          wallId: wall.id,
          angle,
          edgeA,
          edgeB,
          isPassthrough: true,
          halfThickness: halfT,
          outside: isOutsideWall(wall),
          dir: { x: v.x / L, y: v.y / L },
          normal: nUnit,
          lo: b,
          hi: a,
        })
      }
    } else {
      // Normal wall endpoint (start or end)
      const v = getWallDirectionFromJunction(wall, endType)

      const L = Math.sqrt(v.x * v.x + v.y * v.y)
      if (L < 1e-9) continue

      const nUnit = { x: -v.y / L, y: v.x / L }
      const a = endType === 'start' ? offsets.a : -offsets.b
      const b = endType === 'start' ? offsets.b : -offsets.a
      const pA = { x: meetingPoint.x + nUnit.x * a, y: meetingPoint.y + nUnit.y * a }
      const pB = { x: meetingPoint.x - nUnit.x * -b, y: meetingPoint.y - nUnit.y * -b }

      const edgeA = createLineFromPointAndVector(pA, v)
      const edgeB = createLineFromPointAndVector(pB, v)
      const angle = Math.atan2(v.y, v.x)

      processedWalls.push({
        wallId: wall.id,
        angle,
        edgeA,
        edgeB,
        isPassthrough: false,
        halfThickness: halfT,
        outside: isOutsideWall(wall),
        dir: { x: v.x / L, y: v.y / L },
        normal: nUnit,
        lo: b,
        hi: a,
      })
    }
  }

  // Sort by outgoing angle, then by wall ID so equal-angle walls produce the
  // same pairing regardless of scene iteration order.
  processedWalls.sort((a, b) => {
    const angleOrder = a.angle - b.angle
    if (angleOrder !== 0) return angleOrder
    return a.wallId < b.wallId ? -1 : a.wallId > b.wallId ? 1 : 0
  })

  if (processedWalls.length < 2) return new Map()

  if (!connectedWalls.some(({ wall }) => wall.justification !== undefined)) {
    const corner = outsideCornerIntersections(processedWalls, meetingPoint)
    if (corner) return corner
  }

  const wallIntersections = miterAdjacentWalls(processedWalls, meetingPoint)

  const host = connectedWalls.find(({ endType }) => endType === 'passthrough')
  if (host) {
    // A wall T'd into another's body ends square on its face: both edges
    // already meet the host's near face, and closing through the reference
    // vertex would add a triangular sliver inside the host.
    for (const entry of connectedWalls) {
      if (entry.endType === 'passthrough') continue
      const edges = wallIntersections.get(entry.wall.id)
      if (edges?.left && edges.right) {
        edges.closing = {
          x: (edges.left.x + edges.right.x) / 2,
          y: (edges.left.y + edges.right.y) / 2,
        }
      }
    }
  }

  if (connectedWalls.some(({ wall }) => wall.justification !== undefined)) {
    for (const entry of connectedWalls) {
      if (entry.endType === 'passthrough') continue
      const edges = wallIntersections.get(entry.wall.id)
      if (!edges || (host && edges.left && edges.right)) continue
      if (connectedWalls.length === 2) {
        const other = connectedWalls.find((candidate) => candidate !== entry)!
        if (other.endType === 'passthrough') continue
        const bodyLine = (candidate: typeof entry) => {
          const frame = getWallBoundaryFrame(candidate.wall, candidate.endType as 'start' | 'end')
          const offset = getWallBodyCenterOffset(candidate.wall)
          return createLineFromPointAndVector(
            {
              x: frame.point.x + frame.normal.x * offset,
              y: frame.point.y + frame.normal.y * offset,
            },
            frame.tangent,
          )
        }
        const first = bodyLine(entry)
        const second = bodyLine(other)
        const det = first.a * second.b - second.a * first.b
        if (Math.abs(det) < 1e-9) continue
        const closing = {
          x: (first.b * second.c - second.b * first.c) / det,
          y: (second.a * first.c - first.a * second.c) / det,
        }
        const limit = MITER_LIMIT * Math.max(...processedWalls.map((wall) => wall.halfThickness))
        if (Math.hypot(closing.x - meetingPoint.x, closing.y - meetingPoint.y) <= limit) {
          edges.closing = closing
        }
      }
    }
  }

  return wallIntersections
}

// ============================================================================
// MAIN EXPORT
// ============================================================================

export interface WallMiterData {
  /** Stored junctions are addressed by incidence, even for coincident independent groups. */
  endKeys?: Map<string, string>
  // Junction data keyed by junction position key
  junctionData: JunctionData
  // All junctions for quick lookup
  junctions: Map<string, Junction>
}

/**
 * Calculates miter data for all walls on a level
 */
export function calculateLevelMiters(walls: WallNode[], facePadding = 0): WallMiterData {
  const junctions = findJunctions(walls)
  const junctionData: JunctionData = new Map()

  for (const [key, junction] of junctions.entries()) {
    const wallIntersections = calculateJunctionIntersections(junction, facePadding)
    junctionData.set(key, wallIntersections)
  }

  return { junctionData, junctions }
}

export interface WallEndMiters {
  intersectionsAt(wallId: string, end: 'start' | 'end'): WallIntersection | undefined
}

export function wallEndKey(id: string, end: 'start' | 'end') {
  return end + ':' + id
}

export function junctionAtEnd(data: WallMiterData, wall: WallNode, end: 'start' | 'end') {
  const [x, y] = wall[end]
  const key = data.endKeys ? data.endKeys.get(wallEndKey(wall.id, end)) : pointToKey({ x, y })
  return key === undefined ? undefined : data.junctions.get(key)
}

export function miterAtEnd(
  data: WallMiterData | WallEndMiters,
  id: string,
  end: 'start' | 'end',
  point: Point2D,
) {
  return 'intersectionsAt' in data
    ? data.intersectionsAt(id, end)
    : data.junctionData
        .get(data.endKeys ? (data.endKeys.get(wallEndKey(id, end)) ?? '') : pointToKey(point))
        ?.get(id)
}

export function getWallMiterBoundaryPoints(
  wall: WallNode,
  miterData: WallMiterData | WallEndMiters,
  facePadding = 0,
): WallMiterBoundaryPoints | null {
  const faces = getWallFaceOffsets(wall)
  const { a, b } =
    facePadding === 0 ? faces : { a: faces.a + facePadding, b: faces.b - facePadding }
  const startFrame = getWallBoundaryFrame(wall, 'start')
  const endFrame = getWallBoundaryFrame(wall, 'end')
  const startJunction = miterAtEnd(miterData, wall.id, 'start', startFrame.point)
  const endJunction = miterAtEnd(miterData, wall.id, 'end', endFrame.point)

  return {
    startLeft: startJunction?.left ?? {
      x: startFrame.point.x + startFrame.normal.x * a,
      y: startFrame.point.y + startFrame.normal.y * a,
    },
    startRight: startJunction?.right ?? {
      x: startFrame.point.x - startFrame.normal.x * -b,
      y: startFrame.point.y - startFrame.normal.y * -b,
    },
    endLeft: endJunction?.right ?? {
      x: endFrame.point.x + endFrame.normal.x * a,
      y: endFrame.point.y + endFrame.normal.y * a,
    },
    endRight: endJunction?.left ?? {
      x: endFrame.point.x - endFrame.normal.x * -b,
      y: endFrame.point.y - endFrame.normal.y * -b,
    },
  }
}

/**
 * Gets wall IDs that share junctions with the given walls
 */
export function getAdjacentWallIds(allWalls: WallNode[], dirtyWallIds: Set<string>): Set<string> {
  const adjacent = new Set<string>()
  if (dirtyWallIds.size === 0 || allWalls.length === 0) return adjacent

  const dirtyWalls: WallNode[] = []
  for (let i = 0; i < allWalls.length; i++) {
    const wall = allWalls[i]!
    if (dirtyWallIds.has(wall.id)) dirtyWalls.push(wall)
  }
  if (dirtyWalls.length === 0) return adjacent

  // Index dirty endpoints for O(1) corner checks across allWalls.
  const dirtyEndpointOwners = new Map<string, string | null>()
  const dirtyPoints: Array<{ pt: Point2D; wallId: string }> = []
  for (let i = 0; i < dirtyWalls.length; i++) {
    const dw = dirtyWalls[i]!
    const startPt: Point2D = { x: dw.start[0], y: dw.start[1] }
    const endPt: Point2D = { x: dw.end[0], y: dw.end[1] }
    const startKey = pointToKey(startPt)
    const endKey = pointToKey(endPt)
    dirtyEndpointOwners.set(
      startKey,
      dirtyEndpointOwners.has(startKey) && dirtyEndpointOwners.get(startKey) !== dw.id
        ? null
        : dw.id,
    )
    dirtyEndpointOwners.set(
      endKey,
      dirtyEndpointOwners.has(endKey) && dirtyEndpointOwners.get(endKey) !== dw.id ? null : dw.id,
    )
    dirtyPoints.push({ pt: startPt, wallId: dw.id }, { pt: endPt, wallId: dw.id })
  }

  const useGrid = dirtyWalls.length > 4 && allWalls.length > 32
  if (useGrid) {
    // 1. Corner connections (endpoints meeting) in O(N).
    for (let i = 0; i < allWalls.length; i++) {
      const wall = allWalls[i]!
      const sk = pointToKey({ x: wall.start[0], y: wall.start[1] })
      const ownerS = dirtyEndpointOwners.get(sk)
      if (ownerS !== undefined && (ownerS === null || ownerS !== wall.id)) {
        adjacent.add(wall.id)
        continue
      }
      const ek = pointToKey({ x: wall.end[0], y: wall.end[1] })
      const ownerE = dirtyEndpointOwners.get(ek)
      if (ownerE !== undefined && (ownerE === null || ownerE !== wall.id)) {
        adjacent.add(wall.id)
      }
    }

    // 2. Forward T-junctions (dirty endpoint on other wall's segment) via spatial grid.
    const { grid: allGrid, oversized: allOversized } = buildJunctionGrid(allWalls)
    for (let i = 0; i < dirtyPoints.length; i++) {
      const { pt, wallId } = dirtyPoints[i]!
      const cell = allGrid.get(cellKey(pt.x, pt.y))
      for (let b = 0; b < 2; b++) {
        const bucket = b === 0 ? cell : allOversized
        if (!bucket) continue
        for (let j = 0; j < bucket.length; j++) {
          const wall = bucket[j]!
          if (wall.id === wallId || adjacent.has(wall.id)) continue
          if (pointOnWallSegment(pt, wall)) adjacent.add(wall.id)
        }
      }
    }

    // 3. Reverse T-junctions (other wall's endpoint on dirty wall's segment) via dirty grid.
    const { grid: dirtyGrid, oversized: dirtyOversized } = buildJunctionGrid(dirtyWalls)
    const probe: Point2D = { x: 0, y: 0 }
    for (let i = 0; i < allWalls.length; i++) {
      const wall = allWalls[i]!
      if (adjacent.has(wall.id)) continue
      for (let endIdx = 0; endIdx < 2; endIdx++) {
        probe.x = endIdx === 0 ? wall.start[0] : wall.end[0]
        probe.y = endIdx === 0 ? wall.start[1] : wall.end[1]
        const cell = dirtyGrid.get(cellKey(probe.x, probe.y))
        let found = false
        for (let b = 0; b < 2 && !found; b++) {
          const bucket = b === 0 ? cell : dirtyOversized
          if (!bucket) continue
          for (let j = 0; j < bucket.length; j++) {
            const dw = bucket[j]!
            if (dw.id === wall.id) continue
            if (pointOnWallSegment(probe, dw)) {
              adjacent.add(wall.id)
              found = true
              break
            }
          }
        }
        if (found) break
      }
    }

    return adjacent
  }

  // Small dirty set (typical single-wall drag / edit): single pass over allWalls with O(1)
  // corner lookup and fast AABB-rejected segment checks.
  const startPt: Point2D = { x: 0, y: 0 }
  const endPt: Point2D = { x: 0, y: 0 }
  for (let i = 0; i < allWalls.length; i++) {
    const wall = allWalls[i]!
    startPt.x = wall.start[0]
    startPt.y = wall.start[1]
    endPt.x = wall.end[0]
    endPt.y = wall.end[1]

    const ownerS = dirtyEndpointOwners.get(pointToKey(startPt))
    if (ownerS !== undefined && (ownerS === null || ownerS !== wall.id)) {
      adjacent.add(wall.id)
      continue
    }
    const ownerE = dirtyEndpointOwners.get(pointToKey(endPt))
    if (ownerE !== undefined && (ownerE === null || ownerE !== wall.id)) {
      adjacent.add(wall.id)
      continue
    }

    let matched = false
    for (let j = 0; j < dirtyPoints.length; j++) {
      const { pt, wallId } = dirtyPoints[j]!
      if (wallId === wall.id) continue
      if (pointOnWallSegment(pt, wall)) {
        adjacent.add(wall.id)
        matched = true
        break
      }
    }
    if (matched) continue

    for (let j = 0; j < dirtyWalls.length; j++) {
      const dw = dirtyWalls[j]!
      if (dw.id === wall.id) continue
      if (pointOnWallSegment(startPt, dw) || pointOnWallSegment(endPt, dw)) {
        adjacent.add(wall.id)
        break
      }
    }
  }

  return adjacent
}

// Re-export for backwards compatibility
export { pointToKey }
