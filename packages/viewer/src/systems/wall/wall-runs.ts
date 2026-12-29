import {
  type AnyNode,
  type AnyNodeId,
  getLevelAbove,
  getLevelBelow,
  getLevelFloorToFloorHeight,
  getRenderableSlabPolygon,
  getWallCurveFrameAt,
  getWallFaceOffsets,
  getWallPlaneTop,
  getWallThickness,
  isCurvedWall,
  type Point2D,
  pointInPolygon,
  prepareSlabPolygonContext,
  queryWalls,
  type SlabNode,
  slabPolygonContextForLevel,
  type WallNode,
  wallFollowsStorey,
} from '@pascal-app/core'

const CURVE_SAMPLES = 24
const RUN_EPSILON = 1e-7
/** Shorter than this, an open stretch is a rounding sliver between two slabs, not a joint. */
const MIN_OPEN_RUN = 1e-3

/**
 * Plan outline of the band `[start, end]` (arc fractions) of a wall between two offsets across it.
 * A band reaching a wall end runs `overshoot` past it, so a cutter clears the mitered corner.
 */
export function wallRunFootprint(
  wall: WallNode,
  start: number,
  end: number,
  offsets: { left: number; right: number },
  overshoot: number,
): Point2D[] {
  const samples = isCurvedWall(wall) ? Math.max(2, Math.ceil((end - start) * CURVE_SAMPLES)) : 1
  const left: Point2D[] = []
  const right: Point2D[] = []
  for (let index = 0; index <= samples; index++) {
    const frame = getWallCurveFrameAt(wall, start + ((end - start) * index) / samples)
    const extension =
      index === 0 && start <= RUN_EPSILON
        ? -overshoot
        : index === samples && end >= 1 - RUN_EPSILON
          ? overshoot
          : 0
    const x = frame.point.x + frame.tangent.x * extension
    const y = frame.point.y + frame.tangent.y * extension
    left.push({ x: x + frame.normal.x * offsets.left, y: y + frame.normal.y * offsets.left })
    right.push({ x: x + frame.normal.x * offsets.right, y: y + frame.normal.y * offsets.right })
  }
  return [...left, ...right.reverse()]
}

/** Arc fractions where the wall's centreline crosses an edge of `ring`. */
function ringCrossings(line: readonly Point2D[], ring: ReadonlyArray<[number, number]>): number[] {
  const crossings: number[] = []
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1]!
    const dx = line[i]!.x - a.x
    const dy = line[i]!.y - a.y
    for (let j = 0; j < ring.length; j++) {
      const [px, py] = ring[j]!
      const [qx, qy] = ring[(j + 1) % ring.length]!
      const cross = dx * (qy - py) - dy * (qx - px)
      if (Math.abs(cross) < 1e-12) continue
      const t = ((px - a.x) * (qy - py) - (py - a.y) * (qx - px)) / cross
      const u = ((px - a.x) * dy - (py - a.y) * dx) / cross
      if (t >= 0 && t <= 1 && u >= -1e-9 && u <= 1 + 1e-9)
        crossings.push((i - 1 + t) / (line.length - 1))
    }
  }
  return crossings
}

/** A slab drawn on the wall's centreline covers it, whichever way the ray cast falls. */
function onRing(x: number, y: number, ring: ReadonlyArray<[number, number]>): boolean {
  return ring.some(([ax, ay], i) => {
    const [bx, by] = ring[(i + 1) % ring.length]!
    const dx = bx - ax
    const dy = by - ay
    const squared = dx * dx + dy * dy
    const t = squared && Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / squared))
    return Math.hypot(x - ax - t * dx, y - ay - t * dy) <= 1e-4
  })
}

/** Whether any of the plan `outlines` lies over the band `[start, end]` of the wall. */
function liesUnder(
  wall: WallNode,
  start: number,
  end: number,
  length: number,
  outlines: ReadonlyArray<Array<[number, number]>>,
): boolean {
  const samples = Math.max(1, Math.ceil(((end - start) * length) / 0.25))
  for (let i = 0; i < samples; i++) {
    const { x, y } = getWallCurveFrameAt(wall, start + ((end - start) * (i + 0.5)) / samples).point
    if (outlines.some((outline) => pointInPolygon(x, y, outline))) return true
  }
  return false
}

export type WallTopProfile = {
  /** The storey plane the wall reaches to meet a wall standing on it. */
  plane: number
  /** Stretches that stay low: under a slab of the storey above, or carrying no wall of it. */
  covered: Array<{ start: number; end: number; underside: number }>
}

/**
 * The storey plane top is resolved once per wall: one slab above that covers any stretch of it, or
 * only touches a face, lowers the whole wall to its underside and opens the joint everywhere else.
 * This recovers the plane along the open stretches a wall stands on. `null` when there are none, or
 * when no slab above shortens the wall.
 */
export function resolveWallTopProfile(
  wall: WallNode,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  loweredTop: number,
): WallTopProfile | null {
  const level = nodes[levelId]
  if (level?.type !== 'level' || wall.endHeightOffset) return null
  if (!wallFollowsStorey(wall, level.height ?? null)) return null
  const record = nodes as Record<AnyNodeId, AnyNode>
  const above = getLevelAbove(levelId, record)
  if (!above) return null
  // A raised level above leaves a declared gap over this storey's own height.
  const floorToFloor = getLevelFloorToFloorHeight(levelId, record)
  const plane = floorToFloor - Math.max(0, above.baseElevation ?? 0)
  if (plane - loweredTop <= 1e-4) return null

  const context = slabPolygonContextForLevel(above, (id) => nodes[id])
  const underside = (slab: SlabNode) => floorToFloor + slab.elevation - slab.thickness
  const slabs = context.siblingSlabs.filter(
    (slab) => !slab.recessed && slab.polygon.length >= 3 && underside(slab) < plane - 1e-6,
  )
  if (!slabs.some((slab) => Math.abs(underside(slab) - loweredTop) <= 1e-4)) return null

  const samples = isCurvedWall(wall) ? CURVE_SAMPLES : 1
  const line = Array.from(
    { length: samples + 1 },
    (_, index) => getWallCurveFrameAt(wall, index / samples).point,
  )
  const prepared = prepareSlabPolygonContext(context)
  const bodies = slabs.map((slab) => ({
    underside: underside(slab),
    outer: getRenderableSlabPolygon(slab, prepared),
    holes: (slab.holes ?? []).filter((hole) => hole.length >= 3),
  }))
  const cuts = [0, 1]
  for (const { outer, holes } of bodies)
    for (const ring of [outer, ...holes]) cuts.push(...ringCrossings(line, ring))
  cuts.sort((a, b) => a - b)

  const length = line
    .slice(1)
    .reduce((sum, point, i) => sum + Math.hypot(point.x - line[i]!.x, point.y - line[i]!.y), 0)
  const wallsAbove = context.walls.map((other) => {
    const { a, b } = getWallFaceOffsets(other)
    return wallRunFootprint(other, 0, 1, { left: a, right: b }, 0).map(
      ({ x, y }): [number, number] => [x, y],
    )
  })
  const covered: WallTopProfile['covered'] = []
  let open = false
  for (let i = 1; i < cuts.length; i++) {
    const start = cuts[i - 1]!
    const end = cuts[i]!
    if (end - start <= RUN_EPSILON) continue
    const { x, y } = getWallCurveFrameAt(wall, (start + end) / 2).point
    let lowest = plane
    for (const body of bodies)
      if (
        (pointInPolygon(x, y, body.outer) || onRing(x, y, body.outer)) &&
        !body.holes.some((hole) => pointInPolygon(x, y, hole) && !onRing(x, y, hole))
      )
        lowest = Math.min(lowest, body.underside)
    if (lowest === plane) {
      if ((end - start) * length < MIN_OPEN_RUN) continue
      if (liesUnder(wall, start, end, length, wallsAbove)) {
        open = true
        continue
      }
      lowest = loweredTop
    }
    const previous = covered.at(-1)
    if (
      previous &&
      Math.abs(previous.underside - lowest) <= 1e-6 &&
      (start - previous.end) * length < MIN_OPEN_RUN
    )
      previous.end = end
    else covered.push({ start, end, underside: lowest })
  }
  return open ? { plane, covered } : null
}

const planBox = (wall: WallNode) => {
  const margin = getWallThickness(wall) + Math.abs(wall.curveOffset ?? 0)
  const [[ax, az], [bx, bz]] = [wall.start, wall.end]
  return [
    Math.min(ax, bx) - margin,
    Math.min(az, bz) - margin,
    Math.max(ax, bx) + margin,
    Math.max(az, bz) + margin,
  ] as const
}

/** The walls of the storey below that `wall` stands over, whose tops may rise to meet it. */
export function wallsUnder(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
): readonly WallNode[] {
  const below = wall.parentId && getLevelBelow(wall.parentId, nodes as Record<AnyNodeId, AnyNode>)
  if (!below) return []
  const [minX, minZ, maxX, maxZ] = planBox(wall)
  return queryWalls(nodes, below.id).filter((other) => {
    const box = planBox(other)
    return box[0] <= maxX && box[2] >= minX && box[1] <= maxZ && box[3] >= minZ
  })
}

/** {@link resolveWallTopProfile} of a wall as it stands in `nodes`. */
export function wallTopProfileIn(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
): WallTopProfile | null {
  const levelId = wall.parentId
  // A wall that follows its storey stops where the slabs above let it.
  return levelId
    ? resolveWallTopProfile(
        wall,
        levelId,
        nodes,
        getWallPlaneTop(wall, levelId, nodes as Record<AnyNodeId, AnyNode>),
      )
    : null
}
