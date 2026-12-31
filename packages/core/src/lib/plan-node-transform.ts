import type { Vec3 } from '../procedural-items/recipe'
import { carriedPlace } from '../registry/node-place'
import { capabilityOf } from '../registry/registry'
import type {
  AnyNode,
  CeilingMedallionConfig,
  DoorNode,
  FenceNode,
  StairNode,
  WallNode,
} from '../schema'
import { isNativeDoor, isNativeWall, isNativeWindow } from '../schema/element-base-kinds'
import { isGeneralElement } from '../schema/element-class-names'
import { editPaths } from '../utils/declared-references'
import { readRests } from './plan-node-bindings'
import { mirrorRoofPart, mirrorRoofPiece } from './plan-node-roof-mirror'
import {
  cleanZero,
  flipHandleSide,
  flipLeftRight,
  mirroredBodyAxis,
  mirroredRotation,
  normalizeAngleRad,
  turnedRotation,
} from './plan-node-rotation'
import {
  type PlanTransformOp,
  transformPlanPoint,
  transformPlanVector,
  transformPlanYaw,
  transformRing,
} from './plan-transform'

export {
  type PlanTransformOp,
  transformPlanPoint,
  transformPlanVector,
  transformPlanYaw,
  transformRing,
} from './plan-transform'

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

function mirrorWallHostedChild(child: AnyNode): void {
  if (isNativeDoor(child)) {
    const door = child
    if (door.side) door.side = flipFrontBack(door.side)
    door.rotation = mirroredRotation(door.rotation, 'z')
    door.position = [door.position[0], door.position[1], cleanZero(-door.position[2])]
    door.hingesSide = flipLeftRight(door.hingesSide ?? 'left')
    door.handleSide = flipHandleSide(door.handleSide ?? 'right')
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
    return
  }
  if (isNativeWindow(child)) {
    const win = child
    if (win.side) win.side = flipFrontBack(win.side)
    win.rotation = mirroredRotation(win.rotation, 'z')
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
    return
  }
  if (isGeneralElement(child)) {
    // It is placed on the face it hangs from, and the two faces run opposite ways along the wall.
    const { hostedBy, position, rotation } = child
    if (hostedBy?.surfaceId !== 'a' && hostedBy?.surfaceId !== 'b') return
    child.hostedBy = { ...hostedBy, surfaceId: flipWallFace(hostedBy.surfaceId) }
    child.position = [cleanZero(-position[0]), position[1], position[2]]
    child.rotation = mirroredRotation(rotation, 'x')
    return
  }
  if (child.type === 'item' || child.type === 'procedural-item') {
    const rec = child as unknown as {
      side?: 'front' | 'back'
      position: [number, number, number]
      rotation: [number, number, number]
      scale?: [number, number, number]
    }
    if (rec.side) rec.side = flipFrontBack(rec.side)
    rec.rotation = mirroredRotation(rec.rotation, 'z')
    rec.position = [rec.position[0], rec.position[1], cleanZero(-rec.position[2])]
    if (Array.isArray(rec.scale) && rec.scale.length === 3 && typeof rec.scale[0] === 'number') {
      rec.scale = [cleanZero(-rec.scale[0]), rec.scale[1], rec.scale[2]]
    }
  }
}

function mirrorStairSegment(segment: AnyNode): void {
  const rec = segment as unknown as { attachmentSide?: 'front' | 'left' | 'right' }
  if (rec.attachmentSide === 'left' || rec.attachmentSide === 'right') {
    rec.attachmentSide = flipLeftRight(rec.attachmentSide)
  }
}

function transformStandaloneWallChild(node: AnyNode, wall: WallNode, op: PlanTransformOp): void {
  const rec = node as unknown as {
    position?: [number, number, number]
    scale?: [number, number, number]
    wallT?: number
    hingesSide?: 'left' | 'right'
    handleSide?: DoorNode['handleSide']
    slideDirection?: 'left' | 'right'
  }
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
    if (isNativeDoor(node)) {
      rec.hingesSide = flipLeftRight(rec.hingesSide ?? 'left')
      rec.handleSide = flipHandleSide(rec.handleSide ?? 'right')
      rec.slideDirection = flipLeftRight(rec.slideDirection ?? 'left')
    } else if (isNativeWindow(node)) {
      rec.hingesSide = flipLeftRight(rec.hingesSide ?? 'left')
    } else if (
      (node.type === 'item' || node.type === 'procedural-item') &&
      Array.isArray(rec.scale) &&
      rec.scale.length === 3 &&
      typeof rec.scale[0] === 'number'
    ) {
      rec.scale = [cleanZero(-rec.scale[0]), rec.scale[1], rec.scale[2]]
    }
  }
}

const isVec3 = (value: unknown): value is Vec3 =>
  Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === 'number')

function transformStoredPoint(at: unknown, op: PlanTransformOp): unknown {
  if (isVec3(at)) {
    const [x, z] = transformPlanPoint([at[0], at[2]], op)
    return [x, at[1], z]
  }
  const flat = Array.isArray(at) && at.length === 2 && at.every((n) => typeof n === 'number')
  return flat ? transformPlanPoint(at as [number, number], op) : at
}

/** What is painted or drawn in plan inside a kind's own outline. */
const PAINTED = {
  regions: ['regions[].polygon[]'],
  floor: ['floor.regions[].polygon[]'],
  ceiling: ['ceiling.regions[].polygon[]'],
  outline: ['outline[]'],
  center: ['center'],
  strokes: ['strokes[].points[]'],
}

/** A drawn opening remembers how its stair or lift stood when it was cut, and goes by that. */
function carryOwnerPose(node: AnyNode, op: PlanTransformOp): void {
  const metadata = node.metadata as Record<string, unknown> | undefined
  const pose = metadata?.ownerPose as
    | {
        position?: unknown
        rotation?: unknown
        footprint?: { minX: number; maxX: number }
      }
    | undefined
  if (!pose || !isVec3(pose.position) || typeof pose.rotation !== 'number') return
  const { footprint } = pose
  node.metadata = {
    ...metadata,
    ownerPose: {
      ...pose,
      position: transformStoredPoint(pose.position, op),
      rotation: transformPlanYaw(pose.rotation, op),
      ...(footprint && op.kind === 'mirror'
        ? {
            footprint: {
              ...footprint,
              minX: cleanZero(-footprint.maxX),
              maxX: cleanZero(-footprint.minX),
            },
          }
        : {}),
    },
  } as AnyNode['metadata']
}

function applyTransformToSingleNode(
  node: AnyNode,
  op: PlanTransformOp,
  nodeAt: (id: string) => AnyNode | undefined,
  clonedIds: ReadonlySet<string>,
): void {
  const parent = node.parentId ? nodeAt(node.parentId) : undefined

  // Wall-hosted children live in wall-local coordinates: when the host wall is cloned alongside
  // them, the wall carries the plan transform and only single-axis mirror flips wall-side handedness.
  // When cloned standalone on a stationary wall, project the transformed point back along the wall.
  if (isNativeWall(parent)) {
    if (clonedIds.has(parent.id)) {
      if (op.kind === 'mirror') mirrorWallHostedChild(node)
    } else {
      transformStandaloneWallChild(node, parent, op)
    }
    return
  }

  // Stair segments live in stair-local coordinates; only mirror flips turn handedness.
  if (parent?.type === 'stair') {
    if (op.kind === 'mirror') mirrorStairSegment(node)
    return
  }

  // Roof segments inside a cloned roof flip X & trim handedness in roof-local coordinates when mirrored.
  if (parent?.type === 'roof') {
    if (clonedIds.has(parent.id) && op.kind === 'mirror') {
      mirrorRoofPart(node)
    }
    return
  }

  // Pieces inside a cloned roof segment flip segment-local X and handedness when mirrored.
  if (parent?.type === 'roof-segment') {
    if (clonedIds.has(parent.id) && op.kind === 'mirror') {
      mirrorRoofPiece(node)
    }
    return
  }

  // Children nested inside items, procedural items, cabinets, shelves, etc. live in their
  // parent's local frame (except ceiling-hosted items, which store level-space XZ!).
  if (
    parent &&
    parent.type !== 'level' &&
    parent.type !== 'site' &&
    parent.type !== 'building' &&
    parent.type !== 'ceiling'
  ) {
    return
  }

  const carry = (at: [number, number]) => transformPlanPoint(at, op)
  // A kind that says itself where it keeps its points (a dimension, a measurement).
  if (capabilityOf(node, 'place')) {
    Object.assign(
      node,
      carriedPlace(node, carry, (yaw) => transformPlanYaw(yaw, op)),
    )
    return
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

  if (isNativeWall(node) && op.kind === 'mirror') {
    mirrorWallMetadata(node)
  }

  if (node.type === 'fence') {
    const fence = node as FenceNode
    if (Array.isArray(fence.path)) {
      fence.path = fence.path.map((pt) => transformPlanPoint(pt, op))
    }
    if (Array.isArray(fence.tangents)) {
      fence.tangents = fence.tangents.map((t) => (t ? transformPlanVector(t, op) : null))
    }
    if (op.kind === 'mirror' && typeof fence.curveOffset === 'number' && fence.curveOffset !== 0) {
      fence.curveOffset = cleanZero(-fence.curveOffset)
    }
  }

  // 2. Polylines: `[x, z]` on hedges and the like, `[x, y, z]` on pipe, duct and line runs.
  for (const field of ['points', 'path'] as const) {
    const line = record[field]
    if (node.type === 'fence' || !Array.isArray(line)) continue
    record[field] = line.map((at) => transformStoredPoint(at, op))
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
  for (const [field, paths] of Object.entries(PAINTED)) {
    if (!record[field]) continue
    const painted = { [field]: structuredClone(record[field]) }
    editPaths(painted, paths, (at) => transformStoredPoint(at, op))
    record[field] = painted[field]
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

  // 5. Rotation: a yaw (`column`, `stair`) or an Euler tuple (`item`, `procedural-item`, etc.)
  const body = mirroredBodyAxis(node)
  if (typeof record.rotation === 'number' && Number.isFinite(record.rotation)) {
    const yaw = transformPlanYaw(record.rotation, op)
    record.rotation = op.kind === 'mirror' && body === 'z' ? normalizeAngleRad(yaw + Math.PI) : yaw
  } else if (isVec3(record.rotation) && op.kind !== 'translate') {
    record.rotation =
      op.kind === 'mirror'
        ? mirroredRotation(record.rotation, op.axis, body)
        : turnedRotation(record.rotation, (op.angleDeg * Math.PI) / 180)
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
  if (node.type === 'ceiling' && node.medallion) {
    node.medallion = transformMedallion(node.medallion)
  }
  if (node.type === 'zone' && node.ceiling?.medallion) {
    node.ceiling = {
      ...node.ceiling,
      medallion: transformMedallion(node.ceiling.medallion),
    }
  }

  if (node.type === 'floor-opening') carryOwnerPose(node, op)

  // Curved / spiral stairs invert sweep direction under single-axis mirror.
  if (node.type === 'stair' && op.kind === 'mirror') {
    const stair = node as StairNode
    if (
      (stair.stairType === 'curved' || stair.stairType === 'spiral') &&
      typeof stair.sweepAngle === 'number'
    ) {
      stair.sweepAngle = cleanZero(-stair.sweepAngle)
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
  const byId = new Map<string, AnyNode>(clonedNodes.map((node) => [node.id, node]))
  const clonedIds = new Set(byId.keys())
  const nodeAt = (id: string) => byId.get(id) ?? contextNodes?.[id]
  const reseat = readRests(clonedNodes, contextNodes)

  for (const op of ops) {
    for (const node of clonedNodes) {
      applyTransformToSingleNode(node, op, nodeAt, clonedIds)
    }
  }

  const through = (at: Vec3, step: typeof transformPlanPoint): Vec3 => {
    const [x, z] = ops.reduce<[number, number]>((plan, op) => step(plan, op), [at[0], at[2]])
    return [x, at[1], z]
  }
  reseat?.({
    point: (at) => through(at, transformPlanPoint),
    direction: (along) => through(along, transformPlanVector),
    mirrored: ops.filter((op) => op.kind === 'mirror').length % 2 === 1,
  })
}
