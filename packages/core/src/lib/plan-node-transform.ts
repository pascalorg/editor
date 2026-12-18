import { isNode } from '../runtime/node-queries'
import {
  type AnyNode,
  BuildingNode,
  type CeilingMedallionConfig,
  CeilingNode,
  type DoorNode,
  FenceNode,
  LevelNode,
  RoofSegmentNode,
  SiteNode,
  StairNode,
  WallNode,
  type WindowNode,
  ZoneNode,
} from '../schema'

export type PlanTransformOp =
  | { kind: 'translate'; dx: number; dz: number }
  | { kind: 'rotate'; angleDeg: number; center: readonly [number, number] }
  | { kind: 'mirror'; axis: 'x' | 'z'; axisCoord: number }

const cleanZero = (v: number) => (Math.abs(v) < 1e-12 ? 0 : v)

/** Normalize a radian angle into (-π, π]. */
export function normalizeAngleRad(rad: number): number {
  let a = ((((rad + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI
  if (a <= -Math.PI + 1e-12) a = Math.PI
  return cleanZero(a)
}

/** Transform a 2D plan point `[x, z]` by a single plan transform operation. */
export function transformPlanPoint(
  point: readonly [number, number],
  op: PlanTransformOp,
): [number, number] {
  const [x, z] = point
  if (op.kind === 'translate') {
    return [cleanZero(x + op.dx), cleanZero(z + op.dz)]
  }
  if (op.kind === 'mirror') {
    return op.axis === 'x'
      ? [cleanZero(2 * op.axisCoord - x), cleanZero(z)]
      : [cleanZero(x), cleanZero(2 * op.axisCoord - z)]
  }
  const rad = (op.angleDeg * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  const rx = x - op.center[0]
  const rz = z - op.center[1]
  return [cleanZero(op.center[0] + rx * c + rz * s), cleanZero(op.center[1] - rx * s + rz * c)]
}

/** Transform a 2D relative vector `[dx, dz]` (ignores translation / center offsets). */
export function transformPlanVector(
  vec: readonly [number, number],
  op: PlanTransformOp,
): [number, number] {
  const [dx, dz] = vec
  if (op.kind === 'translate') return [cleanZero(dx), cleanZero(dz)]
  if (op.kind === 'mirror') {
    return op.axis === 'x' ? [cleanZero(-dx), cleanZero(dz)] : [cleanZero(dx), cleanZero(-dz)]
  }
  const rad = (op.angleDeg * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return [cleanZero(dx * c + dz * s), cleanZero(-dx * s + dz * c)]
}

/**
 * Transform a Y-axis yaw angle (radians, Three.js right-handed Y-up where local forward is +Z
 * and world forward is `(sin(yaw), 0, cos(yaw))`):
 * - `translate`: unchanged
 * - `rotate`: `yaw + degToRad(angleDeg)`
 * - `mirror` across X (`x' = 2c - x`): `yaw -> -yaw`
 * - `mirror` across Z (`z' = 2c - z`): `yaw -> Math.PI - yaw`
 */
export function transformPlanYaw(yaw: number, op: PlanTransformOp): number {
  if (op.kind === 'translate') return yaw
  if (op.kind === 'rotate') return normalizeAngleRad(yaw + (op.angleDeg * Math.PI) / 180)
  return op.axis === 'x' ? normalizeAngleRad(-yaw) : normalizeAngleRad(Math.PI - yaw)
}

export function transformRing(
  ring: ReadonlyArray<readonly [number, number]>,
  op: PlanTransformOp,
): [number, number][] {
  const next = ring.map((pt) => transformPlanPoint(pt, op))
  // Single-axis reflection flips orientation (det = -1); reverse ring to keep CCW winding.
  return op.kind === 'mirror' ? next.reverse() : next
}

function flipLeftRight<T extends 'left' | 'right'>(value: T): 'left' | 'right' {
  return value === 'left' ? 'right' : 'left'
}

function flipFrontBack(value: 'front' | 'back'): 'front' | 'back' {
  return value === 'front' ? 'back' : 'front'
}

function flipWallFace(value: 'a' | 'b'): 'a' | 'b' {
  return value === 'a' ? 'b' : 'a'
}

function flipWallSlotKey(key: string): string {
  if (key === 'a') return 'b'
  if (key === 'b') return 'a'
  if (key.startsWith('a') && key.length > 1 && key[1] === key[1]!.toUpperCase()) {
    return `b${key.slice(1)}`
  }
  if (key.startsWith('b') && key.length > 1 && key[1] === key[1]!.toUpperCase()) {
    return `a${key.slice(1)}`
  }
  return key
}

function flipWallFaceRotation(rotation: [number, number, number]): [number, number, number] {
  const yaw = rotation[1] ?? 0
  const nextYaw = Math.abs(yaw) > Math.PI / 2 ? 0 : Math.PI
  return [rotation[0] ?? 0, nextYaw, rotation[2] ?? 0]
}

function mirrorWallMetadata(wall: WallNode): void {
  if (typeof wall.curveOffset === 'number' && wall.curveOffset !== 0) {
    wall.curveOffset = cleanZero(-wall.curveOffset)
  }
  if (wall.justification === 'a' || wall.justification === 'b') {
    wall.justification = flipWallFace(wall.justification)
  }
  const prevFront = wall.frontSide
  const prevBack = wall.backSide
  if (prevFront !== undefined || prevBack !== undefined) {
    wall.frontSide = prevBack
    wall.backSide = prevFront
  }
  if (wall.slots) {
    const swapped: Record<string, string> = {}
    for (const [key, val] of Object.entries(wall.slots)) {
      swapped[flipWallSlotKey(key)] = val
    }
    wall.slots = swapped
  }
  if (wall.faceRegions?.length) {
    wall.faceRegions = wall.faceRegions.map((region) => ({
      ...region,
      face: flipWallFace(region.face),
    }))
  }
  if (wall.finishScripts) {
    wall.finishScripts = {
      ...(wall.finishScripts.b ? { a: wall.finishScripts.b } : {}),
      ...(wall.finishScripts.a ? { b: wall.finishScripts.a } : {}),
    }
  }
  for (const kind of ['skirting', 'crown', 'chairRail'] as const) {
    const trim = wall[kind]
    if (!trim) continue
    wall[kind] = {
      ...trim,
      ...(trim.sides === 'a' || trim.sides === 'b' ? { sides: flipWallFace(trim.sides) } : {}),
      ...(trim.spans
        ? { spans: trim.spans.map((span) => ({ ...span, face: flipWallFace(span.face) })) }
        : {}),
    }
  }
}

function mirrorWallHostedItemLike(child: AnyNode): void {
  const rec = child as unknown as {
    side?: 'front' | 'back'
    position: [number, number, number]
    rotation: [number, number, number]
    scale?: [number, number, number]
  }
  if (rec.side) rec.side = flipFrontBack(rec.side)
  rec.rotation = flipWallFaceRotation(rec.rotation)
  rec.position = [rec.position[0], rec.position[1], cleanZero(-rec.position[2])]
  if (Array.isArray(rec.scale) && rec.scale.length === 3 && typeof rec.scale[0] === 'number') {
    rec.scale = [cleanZero(-rec.scale[0]), rec.scale[1], rec.scale[2]]
  }
}

const WALL_HOSTED_MIRROR_HANDLERS: Partial<Record<AnyNode['type'], (child: AnyNode) => void>> = {
  door: (child) => {
    const door = child as DoorNode
    if (door.side) door.side = flipFrontBack(door.side)
    door.rotation = flipWallFaceRotation(door.rotation)
    door.position = [door.position[0], door.position[1], cleanZero(-door.position[2])]
    door.hingesSide = flipLeftRight(door.hingesSide ?? 'left')
    door.handleSide = flipLeftRight(door.handleSide ?? 'right')
    door.slideDirection = flipLeftRight(door.slideDirection ?? 'left')
    const prevLeft = door.sidelightLeft
    const prevRight = door.sidelightRight
    if (prevLeft !== undefined || prevRight !== undefined) {
      door.sidelightLeft = prevRight
      door.sidelightRight = prevLeft
    }
    const prevA = door.casingFaceA
    const prevB = door.casingFaceB
    if (prevA !== undefined || prevB !== undefined) {
      door.casingFaceA = prevB
      door.casingFaceB = prevA
    }
  },
  window: (child) => {
    const win = child as WindowNode
    if (win.side) win.side = flipFrontBack(win.side)
    win.rotation = flipWallFaceRotation(win.rotation)
    win.position = [win.position[0], win.position[1], cleanZero(-win.position[2])]
    win.hingesSide = flipLeftRight(win.hingesSide ?? 'left')
    if (win.shutterSides === 'left' || win.shutterSides === 'right') {
      win.shutterSides = flipLeftRight(win.shutterSides)
    }
    if (Array.isArray(win.columnRatios) && win.columnRatios.length > 1) {
      win.columnRatios = [...win.columnRatios].reverse()
    }
    const prevA = win.casingFaceA
    const prevB = win.casingFaceB
    if (prevA !== undefined || prevB !== undefined) {
      win.casingFaceA = prevB
      win.casingFaceB = prevA
    }
  },
  item: mirrorWallHostedItemLike,
  'procedural-item': mirrorWallHostedItemLike,
}

function mirrorWallHostedChild(child: AnyNode): void {
  WALL_HOSTED_MIRROR_HANDLERS[child.type]?.(child)
}

function mirrorStairSegment(segment: AnyNode): void {
  const rec = segment as unknown as { attachmentSide?: 'front' | 'left' | 'right' }
  if (rec.attachmentSide === 'left' || rec.attachmentSide === 'right') {
    rec.attachmentSide = flipLeftRight(rec.attachmentSide)
  }
}

type StandaloneWallChildRecord = {
  position?: [number, number, number]
  scale?: [number, number, number]
  wallT?: number
  hingesSide?: 'left' | 'right'
  handleSide?: 'left' | 'right'
  slideDirection?: 'left' | 'right'
}

function mirrorStandaloneWallItemLike(rec: StandaloneWallChildRecord): void {
  if (Array.isArray(rec.scale) && rec.scale.length === 3 && typeof rec.scale[0] === 'number') {
    rec.scale = [cleanZero(-rec.scale[0]), rec.scale[1], rec.scale[2]]
  }
}

const STANDALONE_WALL_MIRROR_HANDLERS: Partial<
  Record<AnyNode['type'], (rec: StandaloneWallChildRecord) => void>
> = {
  door: (rec) => {
    rec.hingesSide = flipLeftRight(rec.hingesSide ?? 'left')
    rec.handleSide = flipLeftRight(rec.handleSide ?? 'right')
    rec.slideDirection = flipLeftRight(rec.slideDirection ?? 'left')
  },
  window: (rec) => {
    rec.hingesSide = flipLeftRight(rec.hingesSide ?? 'left')
  },
  item: mirrorStandaloneWallItemLike,
  'procedural-item': mirrorStandaloneWallItemLike,
}

function transformStandaloneWallChild(node: AnyNode, wall: WallNode, op: PlanTransformOp): void {
  const rec = node as unknown as StandaloneWallChildRecord
  if (!Array.isArray(rec.position) || rec.position.length < 3) return
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dz)
  if (length <= 1e-6) return
  const ux = dx / length
  const uz = dz / length
  const along = rec.position[0]
  const worldPt: [number, number] = [wall.start[0] + ux * along, wall.start[1] + uz * along]
  const nextWorld = transformPlanPoint(worldPt, op)
  const projected = (nextWorld[0] - wall.start[0]) * ux + (nextWorld[1] - wall.start[1]) * uz
  const clamped = Math.max(0, Math.min(length, projected))
  rec.position = [cleanZero(clamped), rec.position[1], rec.position[2]]
  if (typeof rec.wallT === 'number') rec.wallT = cleanZero(clamped / length)
  if (op.kind === 'mirror') {
    STANDALONE_WALL_MIRROR_HANDLERS[node.type]?.(rec)
  }
}

function flipRoofTrimLeftRight(trim: Record<string, number>): Record<string, number> {
  return {
    ...trim,
    left: trim.right ?? 0,
    right: trim.left ?? 0,
    frontLeft: trim.frontRight ?? 0,
    frontRight: trim.frontLeft ?? 0,
    backLeft: trim.backRight ?? 0,
    backRight: trim.backLeft ?? 0,
    frontLeftX: trim.frontRightX ?? 0,
    frontRightX: trim.frontLeftX ?? 0,
    frontLeftZ: trim.frontRightZ ?? 0,
    frontRightZ: trim.frontLeftZ ?? 0,
    backLeftX: trim.backRightX ?? 0,
    backRightX: trim.backLeftX ?? 0,
    backLeftZ: trim.backRightZ ?? 0,
    backRightZ: trim.backLeftZ ?? 0,
  }
}

function mirrorRoofChildSegment(node: AnyNode): void {
  if (!isNode(node, RoofSegmentNode)) return
  const seg = node as unknown as {
    position?: [number, number, number]
    rotation?: number
    trim?: Record<string, number>
    conicalStartAngle?: number
    conicalSweepAngle?: number
  }
  if (Array.isArray(seg.position) && seg.position.length === 3) {
    // Roof parent reflects around X in roof-local frame (x' = -x, z' = z, yaw' = -yaw).
    seg.position = [cleanZero(-seg.position[0]), seg.position[1], seg.position[2]]
  }
  if (typeof seg.rotation === 'number' && Number.isFinite(seg.rotation)) {
    seg.rotation = cleanZero(-seg.rotation)
  }
  if (seg.trim && typeof seg.trim === 'object') {
    seg.trim = flipRoofTrimLeftRight(seg.trim)
  }
  if (typeof seg.conicalSweepAngle === 'number' && Number.isFinite(seg.conicalSweepAngle)) {
    seg.conicalSweepAngle = cleanZero(-seg.conicalSweepAngle)
  }
  if (typeof seg.conicalStartAngle === 'number' && Number.isFinite(seg.conicalStartAngle)) {
    seg.conicalStartAngle = normalizeAngleRad(Math.PI - seg.conicalStartAngle)
  }
}

function mirrorRoofSegmentChild(node: AnyNode): void {
  const rec = node as unknown as {
    position?: [number, number, number]
    rotation?: number | [number, number, number]
    roofFace?: 'front' | 'back' | 'left' | 'right'
    scale?: [number, number, number]
  }
  if (Array.isArray(rec.position) && rec.position.length === 3) {
    rec.position = [cleanZero(-rec.position[0]), rec.position[1], rec.position[2]]
  }
  if (typeof rec.rotation === 'number' && Number.isFinite(rec.rotation)) {
    rec.rotation = cleanZero(-rec.rotation)
  } else if (Array.isArray(rec.rotation) && rec.rotation.length === 3) {
    rec.rotation = [rec.rotation[0], cleanZero(-rec.rotation[1]), rec.rotation[2]]
  }
  if (rec.roofFace === 'left' || rec.roofFace === 'right') {
    rec.roofFace = flipLeftRight(rec.roofFace)
  }
  if (Array.isArray(rec.scale) && rec.scale.length === 3 && typeof rec.scale[0] === 'number') {
    rec.scale = [cleanZero(-rec.scale[0]), rec.scale[1], rec.scale[2]]
  }
}

const PARENT_FRAME_HANDLERS: Partial<
  Record<
    AnyNode['type'],
    (node: AnyNode, op: PlanTransformOp, parent: AnyNode, clonedIds: ReadonlySet<string>) => void
  >
> = {
  // Wall-hosted children live in wall-local coordinates: when the host wall is cloned alongside
  // them, the wall carries the plan transform and only single-axis mirror flips wall-side handedness.
  // When cloned standalone on a stationary wall, project the transformed point back along the wall.
  wall: (node, op, parent, clonedIds) => {
    if (clonedIds.has(parent.id)) {
      if (op.kind === 'mirror') mirrorWallHostedChild(node)
    } else {
      transformStandaloneWallChild(node, parent as WallNode, op)
    }
  },
  // Stair segments live in stair-local coordinates; only mirror flips turn handedness.
  stair: (node, op) => {
    if (op.kind === 'mirror') mirrorStairSegment(node)
  },
  // Roof segments inside a cloned roof flip X & trim handedness in roof-local coordinates when mirrored.
  roof: (node, op, parent, clonedIds) => {
    if (clonedIds.has(parent.id) && op.kind === 'mirror') {
      mirrorRoofChildSegment(node)
    }
  },
  // Pieces inside a cloned roof segment flip segment-local X and handedness when mirrored.
  'roof-segment': (node, op, parent, clonedIds) => {
    if (clonedIds.has(parent.id) && op.kind === 'mirror') {
      mirrorRoofSegmentChild(node)
    }
  },
}

const WORLD_CONTAINER_TYPES = new Set<string>([
  LevelNode.shape.type.unwrap().value,
  SiteNode.shape.type.unwrap().value,
  BuildingNode.shape.type.unwrap().value,
  CeilingNode.shape.type.unwrap().value,
])

function applyTransformToSingleNode(
  node: AnyNode,
  op: PlanTransformOp,
  parentById: ReadonlyMap<string, AnyNode>,
  clonedIds: ReadonlySet<string>,
): void {
  const parent = node.parentId ? parentById.get(node.parentId) : undefined

  if (parent) {
    const parentFrameHandler = PARENT_FRAME_HANDLERS[parent.type]
    if (parentFrameHandler) {
      parentFrameHandler(node, op, parent, clonedIds)
      return
    }
    // Children nested inside items, procedural items, cabinets, shelves, etc. live in their
    // parent's local frame (except ceiling-hosted items, which store level-space XZ!).
    if (!WORLD_CONTAINER_TYPES.has(parent.type)) {
      return
    }
  }

  const record = node as unknown as Record<string, unknown>

  // 1. Segment endpoints: wall, beam, fence, separator, etc.
  if (
    Array.isArray(record.start) &&
    record.start.length === 2 &&
    typeof record.start[0] === 'number' &&
    typeof record.start[1] === 'number'
  ) {
    record.start = transformPlanPoint(record.start as [number, number], op)
  }
  if (
    Array.isArray(record.end) &&
    record.end.length === 2 &&
    typeof record.end[0] === 'number' &&
    typeof record.end[1] === 'number'
  ) {
    record.end = transformPlanPoint(record.end as [number, number], op)
  }

  if (isNode(node, WallNode) && op.kind === 'mirror') {
    mirrorWallMetadata(node)
  }

  const isFence = isNode(node, FenceNode)
  if (isFence) {
    if (Array.isArray(node.path)) {
      node.path = node.path.map((pt) => transformPlanPoint(pt, op))
    }
    if (Array.isArray(node.tangents)) {
      node.tangents = node.tangents.map((t) => (t ? transformPlanVector(t, op) : null))
    }
    if (op.kind === 'mirror' && typeof node.curveOffset === 'number' && node.curveOffset !== 0) {
      node.curveOffset = cleanZero(-node.curveOffset)
    }
  }

  // 2. Polylines (`points` / `path` on hedges, ramps, etc. when not already handled)
  if (!isFence && Array.isArray(record.points)) {
    const pts = record.points as unknown[]
    if (pts.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'number')) {
      record.points = (pts as [number, number][]).map((pt) => transformPlanPoint(pt, op))
    }
  }
  if (!isFence && Array.isArray(record.path)) {
    const pts = record.path as unknown[]
    if (pts.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'number')) {
      record.path = (pts as [number, number][]).map((pt) => transformPlanPoint(pt, op))
    }
  }

  // 3. Polygons + holes: zone, slab, ceiling, floor-opening, rock, lawn, planting, paving, etc.
  if (
    Array.isArray(record.polygon) &&
    record.polygon.length >= 3 &&
    Array.isArray(record.polygon[0])
  ) {
    record.polygon = transformRing(record.polygon as [number, number][], op)
  }
  if (Array.isArray(record.holes)) {
    record.holes = (record.holes as unknown[]).map((hole) =>
      Array.isArray(hole) && hole.length >= 3 && Array.isArray(hole[0])
        ? transformRing(hole as [number, number][], op)
        : hole,
    )
  }

  // 4. 3D positions (`[x, y, z]`): items, procedural-items, columns, stairs, trees, etc.
  if (
    Array.isArray(record.position) &&
    record.position.length === 3 &&
    typeof record.position[0] === 'number' &&
    typeof record.position[2] === 'number'
  ) {
    const [nx, nz] = transformPlanPoint([record.position[0], record.position[2]], op)
    record.position = [nx, record.position[1], nz]
  }

  // 5. Y-axis rotation: scalar (`column`, `stair`) or Euler tuple (`item`, `procedural-item`, etc.)
  if (typeof record.rotation === 'number' && Number.isFinite(record.rotation)) {
    record.rotation = transformPlanYaw(record.rotation, op)
  } else if (
    Array.isArray(record.rotation) &&
    record.rotation.length === 3 &&
    typeof record.rotation[1] === 'number'
  ) {
    record.rotation = [
      record.rotation[0],
      transformPlanYaw(record.rotation[1], op),
      record.rotation[2],
    ]
  }

  // Preserve asymmetric item handedness under single-axis mirror via signed local X scale.
  // Combined with transformPlanYaw (yaw -> -yaw for X-mirror, pi - yaw for Z-mirror),
  // flipping local X yields exact R_y(yaw') * S(-sx, sy, sz) = M * R_y(yaw) * S(sx, sy, sz) for both axes.
  if (
    op.kind === 'mirror' &&
    Array.isArray(record.scale) &&
    record.scale.length === 3 &&
    typeof record.scale[0] === 'number'
  ) {
    record.scale = [cleanZero(-record.scale[0]), record.scale[1], record.scale[2]]
  }

  // Transform explicit ceiling medallion placement and offset on ceilings and room intents.
  const transformMedallion = (medallion: CeilingMedallionConfig): CeilingMedallionConfig => ({
    ...medallion,
    ...(medallion.at ? { at: transformPlanPoint(medallion.at, op) } : {}),
    ...(medallion.offset ? { offset: transformPlanVector(medallion.offset, op) } : {}),
  })
  if (isNode(node, CeilingNode) && node.medallion) {
    node.medallion = transformMedallion(node.medallion)
  }
  if (isNode(node, ZoneNode) && node.ceiling?.medallion) {
    node.ceiling = {
      ...node.ceiling,
      medallion: transformMedallion(node.ceiling.medallion),
    }
  }

  // Curved / spiral stairs invert sweep direction under single-axis mirror.
  if (isNode(node, StairNode) && op.kind === 'mirror') {
    if (
      (node.stairType === 'curved' || node.stairType === 'spiral') &&
      typeof node.sweepAngle === 'number'
    ) {
      node.sweepAngle = cleanZero(-node.sweepAngle)
    }
  }
}

/**
 * Mutate a flat set of cloned nodes in place by applying a sequence of plan transform operations
 * (e.g. `[mirror, rotate]` for `detach_level_instance`, `[mirror]` for `mirror_nodes`, or
 * `[translate]` / `[rotate]` for `array_nodes`).
 *
 * `contextNodes` supplies lookup for parents outside the cloned set (e.g. a level, site, ceiling,
 * or wall when cloning a hosted root standalone).
 */
export function transformClonedNodes(
  clonedNodes: readonly AnyNode[],
  ops: readonly PlanTransformOp[],
  contextNodes?: Readonly<Record<string, AnyNode>>,
): void {
  if (ops.length === 0 || clonedNodes.length === 0) return
  const byId = new Map<string, AnyNode>()
  if (contextNodes) {
    for (const [id, node] of Object.entries(contextNodes)) byId.set(id, node)
  }
  const clonedIds = new Set<string>()
  for (const node of clonedNodes) {
    byId.set(node.id, node)
    clonedIds.add(node.id)
  }

  for (const op of ops) {
    for (const node of clonedNodes) {
      applyTransformToSingleNode(node, op, byId, clonedIds)
    }
  }
}
