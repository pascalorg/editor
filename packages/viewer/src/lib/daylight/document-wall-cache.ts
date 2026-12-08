import {
  type AnyNode,
  type AnyNodeId,
  changedNodeKeys,
  getLevelBelow,
  getLevelElevations,
  roomWallInputs,
  verticalLevelIndexes,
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
          const vertical = verticalLevelIndexes(source)
          const invalidateWall = (id: string) => {
            const wall = source[id]
            if (wall?.parentId) this.levels.delete(wall.parentId)
            for (const levelId of vertical.members.get(id)?.bounding ?? [])
              this.levels.delete(levelId)
          }
          let host: AnyNode | undefined = node
          const ancestors = new Set<string>()
          while (host && !ancestors.has(host.id)) {
            ancestors.add(host.id)
            if (host.type === 'wall') {
              invalidateWall(host.id)
              break
            }
            host = source[host.parentId ?? '']
          }
          if (node.type === 'slab') {
            // Its support or covering solid can change the wall in every room it bounds.
            for (const [wallId, member] of vertical.members)
              if (
                member.baseLevel === node.parentId ||
                member.bounding.includes(node.parentId!) ||
                member.top.includes(node.parentId!)
              )
                invalidateWall(wallId)
          }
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
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        if (JSON.stringify(before.get(id)) === JSON.stringify(after.get(id))) continue
        this.levels.delete(id)
        for (const source of [this.nodes, nodes]) {
          const vertical = verticalLevelIndexes(source)
          for (const wallId of new Set([
            ...(vertical.crossedLevels.get(id) ?? []),
            ...(vertical.topLevel.get(id) ?? []),
          ])) {
            const member = vertical.members.get(wallId)!
            this.levels.delete(member.baseLevel)
            for (const levelId of member.bounding) this.levels.delete(levelId)
          }
        }
      }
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
