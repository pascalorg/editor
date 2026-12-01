import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId } from '../schema'
import { wallAdjacencyCandidates } from '../systems/wall/wall-adjacency-index'
import { getAdjacentWallIds } from '../systems/wall/wall-mitering'

export function getHistoryDirtyNodeIds(
  before: Record<string, AnyNode>,
  after: Record<string, AnyNode>,
  changedIds?: Iterable<AnyNodeId>,
): Set<AnyNodeId> {
  const dirty = new Set<AnyNodeId>()
  const changedWalls = new Set<string>()
  const changedHosts = new Set<string>()
  const add = (id: string | null | undefined) => {
    if (id && after[id]) dirty.add(id as AnyNodeId)
  }

  const visitChange = (id: string) => {
    const previous = before[id]
    const next = after[id]
    if (previous === next) return
    add(id)
    add(previous?.parentId)
    add(next?.parentId)

    if (previous?.type === 'wall' || next?.type === 'wall') {
      changedWalls.add(id)
      if (
        previous?.type !== 'wall' ||
        next?.type !== 'wall' ||
        previous.thickness !== next.thickness ||
        previous.justification !== next.justification ||
        previous.height !== next.height ||
        previous.curveOffset !== next.curveOffset
      ) {
        changedHosts.add(id)
      }
    }
  }

  if (changedIds) for (const id of changedIds) visitChange(id)
  else {
    for (const id in before) visitChange(id)
    for (const id in after) if (!before[id]) visitChange(id)
  }

  if (changedWalls.size === 0) return dirty

  for (const nodes of [before, after]) {
    for (const id of changedHosts) {
      for (const node of queryNodes(nodes, { parentId: id, type: ['door', 'window', 'item'] }))
        add(node.id)
    }
    // Both retained boundaries are indexed, so former junctions are invalidated too.
    for (const id of changedWalls) {
      const wall = nodes[id]
      if (wall?.type !== 'wall') continue
      const candidates = wallAdjacencyCandidates(nodes, wall)
      for (const adjacent of getAdjacentWallIds(candidates, new Set([id]))) add(adjacent)
    }
  }
  return dirty
}
