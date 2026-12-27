import type { WallNode } from '../../schema/nodes/wall'

// Stored endpoints define the reference line: a is left, b is right.
// Endpoint snapping and room topology use that line; faces, hosted objects
// and body handles use its offsets. Justification moves the body, never the line.
export type WallJustification = 'a' | 'b'
export type WallFaceOffsets = { a: number; b: number }

export const DEFAULT_WALL_THICKNESS = 0.1

type WallFrame = Pick<WallNode, 'thickness' | 'justification'>

export function getWallFaceOffsets(wall: WallFrame): WallFaceOffsets {
  const thickness = wall.thickness ?? DEFAULT_WALL_THICKNESS
  if (wall.justification === 'a') return { a: thickness, b: 0 }
  if (wall.justification === 'b') return { a: 0, b: -thickness }
  return { a: thickness / 2, b: -thickness / 2 }
}

export function getWallBodyCenterOffset(wall: WallFrame): number {
  const { a, b } = getWallFaceOffsets(wall)
  return (a + b) / 2
}
