import {
  type AnyNode,
  type AnyNodeId,
  changedNodeKeys,
  getLevelBelow,
  getLevelElevations,
  roomWallInputs,
} from '@pascal-app/core'
import { type DocumentRoomWall, hasWallItemCutters } from './document-walls'

/** Retain unaffected levels across document revisions, including edits outside room geometry. */
export class DocumentWallCache {
  private nodes: Readonly<Record<string, AnyNode>> | undefined
  private readonly levels = new Map<string, { index: number; walls: DocumentRoomWall[] }>()

  read(nodes: Readonly<Record<string, AnyNode>>, ids: string[]): DocumentRoomWall[] {
    if (this.nodes && this.nodes !== nodes) {
      for (const id of changedNodeKeys(this.nodes, nodes)) {
        for (const source of [this.nodes, nodes]) {
          let node = source[id]
          if (!node) continue
          if (node.type === 'site') {
            this.levels.clear()
            break
          }
          if (
            ['building', 'level', 'slab', 'wall', 'zone', 'ceiling', 'separator'].includes(
              node.type,
            )
          ) {
            const elevations = getLevelElevations(source as Record<AnyNodeId, AnyNode>)
            if (node.type === 'building') {
              for (const id of this.levels.keys())
                if (elevations.get(id)?.buildingId === node.id) this.levels.delete(id)
            } else {
              const levelId = node.type === 'level' ? node.id : node.parentId
              if (levelId) {
                this.levels.delete(levelId)
                const below = getLevelBelow(levelId, source as Record<AnyNodeId, AnyNode>)
                if (below) this.levels.delete(below.id)
              }
            }
            continue
          }
          let wallInput = false
          const visited = new Set<string>()
          while (node && node.type !== 'level' && !visited.has(node.id)) {
            if (node.type === 'wall') wallInput = true
            visited.add(node.id)
            node = source[node.parentId ?? '']
          }
          if (wallInput && node?.type === 'level') this.levels.delete(node.id)
        }
      }
    }
    if (this.nodes && this.nodes !== nodes) {
      // Level edits and base slabs can move the rest of the stack without editing its nodes.
      const before = getLevelElevations(this.nodes as Record<AnyNodeId, AnyNode>)
      const after = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
      for (const id of this.levels.keys())
        if (JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id))) this.levels.delete(id)
    }
    this.nodes = nodes
    const active = new Set(ids)
    for (const id of this.levels.keys()) if (!active.has(id)) this.levels.delete(id)
    return ids.flatMap((id, index) => {
      let cached = this.levels.get(id)
      if (!cached || cached.index !== index) {
        cached = {
          index,
          walls: roomWallInputs(nodes, id).map((wall) => ({ ...wall, levelIndex: index })),
        }
        this.levels.set(id, cached)
      }
      // Artifact arrival/removal need not edit the document or invalidate the level cache.
      return cached.walls.filter((input) => !hasWallItemCutters(input.wall, nodes))
    })
  }
}
