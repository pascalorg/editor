import {
  type AnyNode,
  type AnyNodeId,
  areSemanticValuesEqual,
  changedNodeKeys,
  getLevelBelow,
  getLevelElevations,
  isNativeSlab,
  isNativeWall,
  queryWalls,
  roomWallInputSteps,
  verticalLevelIndexes,
} from '@pascal-app/core'
import { type DocumentRoomWall, hasWallItemCutters } from './document-walls'

/** Retain unaffected levels across document revisions, including edits outside room geometry. */
export class DocumentWallCache {
  private nodes: Readonly<Record<string, AnyNode>> | undefined
  private readonly levels = new Map<string, { index: number; walls: DocumentRoomWall[] }>()

  read(nodes: Readonly<Record<string, AnyNode>>, ids: string[]): DocumentRoomWall[] {
    const steps = this.readSteps(nodes, ids)
    let result = steps.next()
    while (!result.done) result = steps.next()
    return result.value
  }

  *readSteps(
    nodes: Readonly<Record<string, AnyNode>>,
    ids: string[],
  ): Generator<void, DocumentRoomWall[]> {
    let stackChanged = false
    if (this.nodes && this.nodes !== nodes) {
      for (const id of changedNodeKeys(this.nodes, nodes)) {
        yield
        for (const source of [this.nodes, nodes]) {
          let node = source[id]
          if (!node) continue
          if (['building', 'site', 'level', 'slab'].includes(node.type)) stackChanged = true
          const invalidateWall = (id: string) => {
            const wall = source[id]
            if (wall?.parentId) this.levels.delete(wall.parentId)
            for (const levelId of verticalLevelIndexes(source).members.get(id)?.bounding ?? [])
              this.levels.delete(levelId)
          }
          let host: AnyNode | undefined = node
          const ancestors = new Set<string>()
          while (host && !ancestors.has(host.id)) {
            ancestors.add(host.id)
            if (isNativeWall(host)) {
              invalidateWall(host.id)
              break
            }
            host = source[host.parentId ?? '']
          }
          if (isNativeSlab(node) && node.parentId) {
            const vertical = verticalLevelIndexes(source)
            for (const wall of queryWalls(source, node.parentId))
              if (vertical.members.has(wall.id)) invalidateWall(wall.id)
            for (const wallId of vertical.boundingLevels.get(node.parentId) ?? [])
              invalidateWall(wallId)
            for (const wallId of vertical.topLevel.get(node.parentId) ?? []) invalidateWall(wallId)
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
          }
        }
      }
    }
    if (stackChanged && this.nodes && this.nodes !== nodes) {
      // Level edits and base slabs can move the rest of the stack without editing its nodes.
      const before = getLevelElevations(this.nodes as Record<AnyNodeId, AnyNode>)
      const after = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        if (areSemanticValuesEqual(before.get(id), after.get(id))) continue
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
    const walls: DocumentRoomWall[] = []
    for (const [index, id] of ids.entries()) {
      yield
      let cached = this.levels.get(id)
      if (!cached || cached.index !== index) {
        cached = {
          index,
          walls: (yield* roomWallInputSteps(nodes, id)).map((wall) => ({
            ...wall,
            levelIndex: index,
          })),
        }
        this.levels.set(id, cached)
      }
      // Artifact arrival/removal need not edit the document or invalidate the level cache.
      for (const input of cached.walls)
        if (!hasWallItemCutters(input.wall, nodes)) walls.push(input)
    }
    return walls
  }
}
