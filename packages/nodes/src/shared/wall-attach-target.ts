import {
  type AnyNode,
  type AnyNodeId,
  getWallArcData,
  getWallCurveFrameAt,
  getWallCurveLength,
  isCurvedWall,
  isNativeWall,
  TUNING,
  type WallNode,
} from '@pascal-app/core'

export type WallHit = {
  wall: WallNode
  /** Distance along the wall from `start` (clamped to [0, length]). */
  localX: number
  /** Signed perpendicular distance from the wall axis (+ on the "front" side). */
  perpDistance: number
  /** Which face of the wall the pointer was on. */
  side: 'front' | 'back'
  /** Wall direction unit vector, x. */
  dirX: number
  /** Wall direction unit vector, y (== z in plan). */
  dirY: number
  /** Wall length in metres. */
  wallLength: number
  /**
   * Rotation around Y in **wall-local** space — 0 for the front face,
   * π for the back. Matches the 3D `calculateItemRotation(normal)`
   * convention (normal +Z → 0, normal -Z → π). Items / doors / windows
   * are children of the wall mesh, so their `rotation.y` is in the
   * wall's local frame; writing a world-space rotation here would mis-
   * orient the node by `wallRotation` (off by 90° on vertical walls).
   */
  itemRotation: number
}

type CurvedWallPlanHit = {
  distance: number
  localX: number
  perpDistance: number
  dirX: number
  dirY: number
  wallLength: number
}

type WallPlanAttachment = Omit<WallHit, 'wall'> & {
  distance: number
}

function closestCurvedWallInPlan(
  wall: WallNode,
  planPoint: readonly [number, number],
  maxDistance: number,
): CurvedWallPlanHit | null {
  const arc = getWallArcData(wall)
  const wallLength = getWallCurveLength(wall)
  if (!arc || wallLength <= 1e-6) return null

  const pointAngle = Math.atan2(planPoint[1] - arc.center.y, planPoint[0] - arc.center.x)
  let directedAngle = (pointAngle - arc.startAngle) * arc.direction
  while (directedAngle < 0) directedAngle += Math.PI * 2

  const candidates = [0, 1]
  const arcAngle = Math.abs(arc.delta)
  if (directedAngle <= arcAngle) candidates.push(directedAngle / arcAngle)

  let best: { distance: number; t: number } | null = null
  for (const t of candidates) {
    const frame = getWallCurveFrameAt(wall, t)
    const distance = Math.hypot(planPoint[0] - frame.point.x, planPoint[1] - frame.point.y)
    if (!best || distance < best.distance) best = { distance, t }
  }
  if (!best || best.distance > maxDistance) return null

  const frame = getWallCurveFrameAt(wall, best.t)
  const perpDistance =
    (planPoint[0] - frame.point.x) * frame.normal.x +
    (planPoint[1] - frame.point.y) * frame.normal.y
  return {
    distance: best.distance,
    localX: wallLength * best.t,
    perpDistance,
    dirX: frame.tangent.x,
    dirY: frame.tangent.y,
    wallLength,
  }
}

/** Resolve a plan point against one wall, including its curved centerline. */
export function resolveWallAttachmentAtPlanPoint(
  wall: WallNode,
  planPoint: readonly [number, number],
  maxDistance = TUNING.wall.openingHost,
): WallPlanAttachment | null {
  if (!isCurvedWall(wall)) {
    const dx = wall.end[0] - wall.start[0]
    const dz = wall.end[1] - wall.start[1]
    const wallLength = Math.hypot(dx, dz)
    if (wallLength <= 1e-6) return null
    const dirX = dx / wallLength
    const dirY = dz / wallLength
    const px = planPoint[0] - wall.start[0]
    const pz = planPoint[1] - wall.start[1]
    const localX = Math.max(0, Math.min(wallLength, px * dirX + pz * dirY))
    const perpDistance = px * -dirY + pz * dirX
    const closestX = wall.start[0] + dirX * localX
    const closestZ = wall.start[1] + dirY * localX
    const distance = Math.hypot(planPoint[0] - closestX, planPoint[1] - closestZ)
    if (distance > maxDistance) return null
    const side: 'front' | 'back' = perpDistance >= 0 ? 'front' : 'back'
    return {
      distance,
      localX,
      perpDistance,
      side,
      dirX,
      dirY,
      wallLength,
      itemRotation: side === 'front' ? 0 : Math.PI,
    }
  }

  const curvedHit = closestCurvedWallInPlan(wall, planPoint, maxDistance)
  if (!curvedHit || curvedHit.distance > maxDistance) return null
  const side: 'front' | 'back' = curvedHit.perpDistance >= 0 ? 'front' : 'back'
  return {
    distance: curvedHit.distance,
    localX: curvedHit.localX,
    perpDistance: curvedHit.perpDistance,
    side,
    dirX: curvedHit.dirX,
    dirY: curvedHit.dirY,
    wallLength: curvedHit.wallLength,
    itemRotation: side === 'front' ? 0 : Math.PI,
  }
}

/** Closest attachment in plan, including curved walls. */
export function findClosestWallAttachmentInPlan(
  planPoint: readonly [number, number],
  nodes: Record<AnyNodeId, AnyNode>,
  parentLevelId: AnyNodeId | null,
): WallHit | null {
  if (!parentLevelId) return null
  const level = nodes[parentLevelId]
  const childIds = (level as unknown as { children?: AnyNodeId[] })?.children
  if (!Array.isArray(childIds)) return null

  let best: { hit: WallHit; distance: number } | null = null
  for (const childId of childIds) {
    const node = nodes[childId]
    if (!isNativeWall(node)) continue
    const attachment = resolveWallAttachmentAtPlanPoint(node, planPoint)
    if (!attachment || (best && attachment.distance >= best.distance)) continue
    best = { hit: { wall: node, ...attachment }, distance: attachment.distance }
  }
  return best?.hit ?? null
}

/**
 * Whether a wall-hosted opening would overlap another child of its wall. The rule lives in
 * core, shared with every agent surface (`planWallOpening`); re-exported for the tools here.
 */
export { hasWallChildOverlap } from '@pascal-app/core/building'
