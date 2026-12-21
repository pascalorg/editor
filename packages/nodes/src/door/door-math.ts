import {
  getWallBodyCenterOffset,
  getWallCurveFrameAt,
  getWallCurveLength,
  type WallNode,
} from '@pascal-app/core'

/**
 * Converts wall-local (X along wall, Y = height above wall base, Z = offset
 * from the wall centre plane along its normal) to world XYZ.
 */
export function wallLocalToWorld(
  wallNode: WallNode,
  localX: number,
  localY: number,
  levelYOffset = 0,
  slabElevation = 0,
  localZ = 0,
): [number, number, number] {
  const wallLength = getWallCurveLength(wallNode)
  const frame = getWallCurveFrameAt(wallNode, wallLength > 1e-6 ? localX / wallLength : 0)
  // `localZ` is measured from the body's centre plane, which a justified wall
  // sets off its reference line.
  const across = getWallBodyCenterOffset(wallNode) + localZ
  return [
    frame.point.x + frame.normal.x * across,
    slabElevation + localY + levelYOffset,
    frame.point.y + frame.normal.y * across,
  ]
}

/** Door centre on its wall: the shared rule in core (`clampDoorToWall`). */
export { clampDoorToWall as clampToWall } from '@pascal-app/core/building'

// Wall-child overlap is shared by door + window placement (one source of
// truth in `shared/wall-attach-target.ts`). Re-exported here so existing
// `./door-math` importers don't change.
export { hasWallChildOverlap } from '../shared/wall-attach-target'
