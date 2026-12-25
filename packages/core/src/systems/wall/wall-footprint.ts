import type { WallNode } from '../../schema'
import { getWallSurfacePolygon, isCurvedWall } from './wall-curve'
import {
  getWallMiterBoundaryPoints,
  miterAtEnd,
  type Point2D,
  type WallEndMiters,
  type WallMiterData,
} from './wall-mitering'
import { DEFAULT_WALL_THICKNESS, getWallFaceOffsets } from './wall-offsets'

export { initializeWallLayout, projectRoomJoins } from './wall-authoring'
export { faceOnLine, justificationForFaceOnLine } from './wall-frame'
export { calculateWallMiters } from './wall-joins'
export { calculateLevelMiters, type Point2D, type WallMiterData } from './wall-mitering'
export { DEFAULT_WALL_THICKNESS } from './wall-offsets'
export { roomSideFaces } from './wall-room-sides'
export const DEFAULT_WALL_HEIGHT = 2.5
export const CURVED_WALL_SURFACE_SEGMENTS = 24

export function getWallThickness(wallNode: WallNode): number {
  return wallNode.thickness ?? DEFAULT_WALL_THICKNESS
}

export function getWallPlanFootprint(
  wallNode: WallNode,
  miterData: WallMiterData | WallEndMiters,
): Point2D[] {
  const wallStart: Point2D = { x: wallNode.start[0], y: wallNode.start[1] }
  const wallEnd: Point2D = { x: wallNode.end[0], y: wallNode.end[1] }
  const { a, b } = getWallFaceOffsets(wallNode)
  const v = { x: wallEnd.x - wallStart.x, y: wallEnd.y - wallStart.y }
  const L = Math.sqrt(v.x * v.x + v.y * v.y)

  if (L < 1e-9) {
    return []
  }
  const nUnit = { x: -v.y / L, y: v.x / L }
  const startJunction = miterAtEnd(miterData, wallNode.id, 'start', wallStart)
  const endJunction = miterAtEnd(miterData, wallNode.id, 'end', wallEnd)

  if (isCurvedWall(wallNode)) {
    const boundaryPoints = getWallMiterBoundaryPoints(wallNode, miterData)
    if (!boundaryPoints) {
      return []
    }

    const { startLeft, startRight, endLeft, endRight } = boundaryPoints

    return getWallSurfacePolygon(wallNode, CURVED_WALL_SURFACE_SEGMENTS, {
      endLeft,
      endRight,
      startLeft,
      startRight,
    })
  }

  const pStartLeft: Point2D = startJunction?.left || {
    x: wallStart.x + nUnit.x * a,
    y: wallStart.y + nUnit.y * a,
  }
  const pStartRight: Point2D = startJunction?.right || {
    x: wallStart.x - nUnit.x * -b,
    y: wallStart.y - nUnit.y * -b,
  }
  const pEndLeft: Point2D = endJunction?.right || {
    x: wallEnd.x + nUnit.x * a,
    y: wallEnd.y + nUnit.y * a,
  }
  const pEndRight: Point2D = endJunction?.left || {
    x: wallEnd.x - nUnit.x * -b,
    y: wallEnd.y - nUnit.y * -b,
  }

  const polygon: Point2D[] = [pStartRight, pEndRight]
  if (endJunction) polygon.push(...getWallJunctionClosing(endJunction, wallEnd))
  polygon.push(pEndLeft, pStartLeft)
  if (startJunction) polygon.push(...getWallJunctionClosing(startJunction, wallStart))

  return polygon
}

/**
 * The points that close a wall end at a junction in `getWallPlanFootprint`'s polygon: one point,
 * or several where a T-junction's closing path goes around the joint. Readers that index into the
 * polygon (front/back edges) must count these rather than assume one.
 */
export function getWallJunctionClosing(
  junction: { closing?: Point2D; closingPath?: Point2D[] },
  end: Point2D,
): Point2D[] {
  return junction.closingPath ?? [junction.closing ?? end]
}
