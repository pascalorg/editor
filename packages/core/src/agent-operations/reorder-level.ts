import { refuse } from '../agent-tools/refusal'
import { getLevelDisplayName } from '../lib/level-name'
import type { AnyNode, LevelNode } from '../schema'
import { roofLevelOrderBreach } from '../services/roof-level'
import type { AgentOperation, SceneChanges } from './types'

export type ReorderLevelInput = {
  levelId: string
  newFloorIndex: number
}

/**
 * `reorder_level`: change a level's floor index within its building, shifting levels at or above
 * `newFloorIndex` up while enforcing that roof levels stay above storeys.
 */
export const reorderLevel: AgentOperation<ReorderLevelInput> = (nodes, input) => {
  const { levelId, newFloorIndex } = input
  const level = nodes[levelId]
  if (!level) refuse('node_not_found', `Node "${levelId}" not found`, { levelId })
  if (level.type !== 'level') refuse('not_a_level', `Node "${levelId}" is not a level`, { levelId })

  const buildingId = level.parentId
  if (!buildingId) refuse('no_building', 'Level has no parent building', { levelId })

  const building = nodes[buildingId]
  if (building?.type !== 'building') refuse('no_building', 'Parent building not found', { levelId })

  const siblingLevels = (building.children ?? [])
    .map((childId) => nodes[childId])
    .filter((node): node is LevelNode => node?.type === 'level' && node.id !== levelId)

  const updates: { id: string; data: Partial<AnyNode> }[] = siblingLevels
    .filter((sibling) => sibling.level >= newFloorIndex)
    .map((sibling) => ({
      id: sibling.id,
      data: { level: sibling.level + 1 },
    }))
  updates.push({ id: levelId, data: { level: newFloorIndex } })

  const nextFloors = new Map(updates.map(({ id, data }) => [id, (data as { level: number }).level]))
  if (roofLevelOrderBreach(nodes as never, nextFloors)) {
    refuse(
      'roof_level_on_top',
      `Moving ${getLevelDisplayName(level)} to floor index ${newFloorIndex} would put the roof level under a storey; it stays on top. A new storey from add_level goes under it.`,
      { levelId, newFloorIndex },
    )
  }

  const changes: SceneChanges = { update: updates }
  return {
    changes,
    result: {
      ok: true,
      levelId,
      newFloorIndex,
      message: `Moved level to floor index ${newFloorIndex}`,
    },
  }
}
