import type { WallNode } from '@pascal-app/core'
import type { RunWallAttachment } from '@pascal-app/editor/distribution'

type Point = [number, number, number]

export type WallRunMoveResult = {
  path: Point[]
  attachment: RunWallAttachment
}

/** Recompute persisted U/V coordinates after a 3D endpoint edit. */
export function refreshWallRunAttachment(
  path: readonly Point[],
  attachment: RunWallAttachment,
  wall: WallNode,
): RunWallAttachment {
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dz)
  if (length < 1e-9 || path.length < 2) return attachment
  const tx = dx / length
  const tz = dz / length
  const toUV = (point: Point): [number, number] => [
    (point[0] - wall.start[0]) * tx + (point[2] - wall.start[1]) * tz,
    point[1],
  ]
  return {
    ...attachment,
    startUV: toUV(path[0]!),
    endUV: toUV(path[path.length - 1]!),
  }
}

/** A wall-attached run with its middle at a place on the wall: it slides along and up it only. */
export function translateWallRun(
  path: readonly Point[],
  attachment: RunWallAttachment,
  wall: WallNode,
  to: Point,
): WallRunMoveResult | null {
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dz)
  if (length < 1e-9 || path.length === 0) return null
  const [tx, tz] = [dx / length, dz / length]
  const middle = (axis: 0 | 1 | 2) => path.reduce((sum, p) => sum + p[axis], 0) / path.length
  const deltaU = (to[0] - middle(0)) * tx + (to[2] - middle(2)) * tz
  const deltaV = to[1] - middle(1)
  return {
    path: path.map(([x, y, z]) => [x + tx * deltaU, y + deltaV, z + tz * deltaU]),
    attachment: {
      ...attachment,
      startUV: [attachment.startUV[0] + deltaU, attachment.startUV[1] + deltaV],
      endUV: [attachment.endUV[0] + deltaU, attachment.endUV[1] + deltaV],
    },
  }
}
