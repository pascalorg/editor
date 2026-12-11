import { frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'
export function shelfBoardSurfaces(
  node: Extract<AnyNode, { type: 'shelf' }>,
): { id: string; height: number }[] {
  const boards = Array.from({ length: node.rows }, (_, i) => ({
    id: node.boardIds?.[i] ?? `board-${i + 1}`,
    height: ((i + 1) * node.height) / node.rows + node.thickness,
  }))
  if (node.withBottom && (node.style === 'cubby' || node.style === 'bookshelf'))
    boards.unshift({ id: 'bottom', height: node.thickness })
  return boards
}
export const shelfSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'shelf' }>> = {
  features: (node, get) => {
    return shelfBoardSurfaces(node).map((board) => `board:${board.id}`)
  },
  evaluate: (node, feature, u, v, get) => {
    return frame([u, shelfBoardSurfaces(node).find((b) => `board:${b.id}` === feature)!.height, v])
  },
}
