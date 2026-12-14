import { queryNodes } from '../../runtime/node-queries'
import type { AnyNode, WallNode } from '../../schema'

const readers = new WeakMap<object, (wall: WallNode) => WallNode[]>()
const CELL_SIZE = 4
const TOLERANCE = 0.001

/** Cells covering the same chord used by the miter adjacency predicate. */
export function wallAdjacencyCells(wall: WallNode): string[] | null {
  if (!Array.isArray(wall.start) || !Array.isArray(wall.end)) return null
  const minX = Math.floor((Math.min(wall.start[0], wall.end[0]) - TOLERANCE) / CELL_SIZE)
  const maxX = Math.floor((Math.max(wall.start[0], wall.end[0]) + TOLERANCE) / CELL_SIZE)
  const minY = Math.floor((Math.min(wall.start[1], wall.end[1]) - TOLERANCE) / CELL_SIZE)
  const maxY = Math.floor((Math.max(wall.start[1], wall.end[1]) + TOLERANCE) / CELL_SIZE)
  if (
    ![minX, maxX, minY, maxY].every(Number.isSafeInteger) ||
    (maxX - minX + 1) * (maxY - minY + 1) > 4096
  )
    return null
  const keys: string[] = []
  for (let x = minX; x <= maxX; x++) for (let y = minY; y <= maxY; y++) keys.push(`${x},${y}`)
  return keys
}

export function registerWallAdjacencyQuery(nodes: object, query: (wall: WallNode) => WallNode[]) {
  readers.set(nodes, query)
}

export function wallAdjacencyCandidates(
  nodes: Record<string, AnyNode>,
  wall: WallNode,
): WallNode[] {
  return (
    readers.get(nodes)?.(wall) ??
    queryNodes<WallNode>(nodes, { type: 'wall', parentId: wall.parentId })
  )
}
