import type { AnyNodeId, WallNode } from '@pascal-app/core'

import { along, dot, less } from '../placement-scene'
export type RunPoint = [number, number, number]

export type RunWallSide = 'front' | 'back'

export type RunSurfaceFrame = {
  origin: RunPoint
  normal: RunPoint
  tangent: RunPoint
  bitangent: RunPoint
}

export type RunSurfaceBounds = {
  minU: number
  maxU: number
  minV: number
  maxV: number
}

export type RunWallAttachment = {
  wallId: WallNode['id']
  side: RunWallSide
  startUV: [number, number]
  endUV: [number, number]
  offset: number
}

/**
 * The surface selected for the current run. A wall target is semantic: the
 * host id and side are required so later snapping cannot fall back to any
 * other object that happens to be close in the viewport.
 */
export type RunSurfaceTarget =
  | {
      kind: 'floor' | 'ceiling' | 'surface'
      hostId?: AnyNodeId
      levelId: AnyNodeId
      frame: RunSurfaceFrame
    }
  | {
      kind: 'wall'
      levelId: AnyNodeId
      hostId: AnyNodeId
      side: RunWallSide
      frame: RunSurfaceFrame
      bounds: RunSurfaceBounds
    }

/** Move a run centerline clear of a wall face along the captured normal. */
export function offsetRunPointFromSurface(
  point: RunPoint,
  target: RunSurfaceTarget | null,
  offset: number,
): RunPoint {
  return target ? along(point, target.frame.normal, offset) : [...point]
}

export function runPointToSurfaceUV(
  point: RunPoint,
  target: Extract<RunSurfaceTarget, { kind: 'wall' }>,
): [number, number] {
  const { origin, tangent, bitangent } = target.frame
  const delta = less(point, origin)
  return [dot(delta, tangent), dot(delta, bitangent)]
}

export function createRunWallAttachment(
  wallId: WallNode['id'],
  side: RunWallSide,
  start: RunPoint,
  end: RunPoint,
  target: Extract<RunSurfaceTarget, { kind: 'wall' }>,
  offset: number,
): RunWallAttachment {
  return {
    wallId,
    side,
    startUV: runPointToSurfaceUV(start, target),
    endUV: runPointToSurfaceUV(end, target),
    offset,
  }
}
