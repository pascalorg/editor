import type { LossGuard } from '../agent-tools/acknowledge'
import { refuse } from '../agent-tools/refusal'
import { achievedChanges } from './achieved'
import { planGuardedDeletion } from './deletion-plan'
import type { AgentOperation } from './types'

export type RemoveLevelInput = {
  levelId: string
  acknowledge?: LossGuard[]
}

/**
 * `remove_level`: remove a level and all its children when at least one sibling level remains in
 * its building, returning the adjacent fallback level id.
 */
export const removeLevel: AgentOperation<RemoveLevelInput> = (nodes, input) => {
  const { levelId } = input
  const level = nodes[levelId]
  if (!level) refuse('node_not_found', `Node "${levelId}" not found`, { levelId })
  if (level.type !== 'level') refuse('not_a_level', `Node "${levelId}" is not a level`, { levelId })

  const buildingId = level.parentId
  if (!buildingId) refuse('no_building', 'Level has no parent building', { levelId })

  const building = nodes[buildingId]
  if (building?.type !== 'building') refuse('no_building', 'Parent building not found', { levelId })

  const siblingLevelIds: string[] = (building.children ?? []).filter(
    (childId) => nodes[childId]?.type === 'level',
  )
  if (siblingLevelIds.length <= 1) {
    refuse('last_level', 'Cannot remove the only level in the building', { levelId })
  }

  const { changes } = planGuardedDeletion(nodes, levelId, {
    verb: 'remove',
    idField: 'levelId',
    acknowledge: input.acknowledge,
  })

  const currentIndex = siblingLevelIds.indexOf(levelId)
  const fallbackLevelId =
    siblingLevelIds[currentIndex - 1] ?? siblingLevelIds[currentIndex + 1] ?? null

  return {
    changes,
    result: {
      ok: true,
      removedLevelId: levelId,
      newActiveLevelId: fallbackLevelId,
      message: `Removed level "${level.name ?? levelId}" and all its contents`,
      achieved: achievedChanges(nodes, changes),
    },
  }
}
