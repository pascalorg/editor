import { refuse } from '../agent-tools/refusal'
import { findSurvivingLinkedDependents } from '../lib/level-instance'
import { achievedChanges } from './achieved'
import { descendantsOf } from './scene-queries'
import type { AgentOperation, SceneChanges } from './types'

export type RemoveLevelInput = {
  levelId: string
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

  const removed = new Set<string>([levelId, ...descendantsOf(nodes, levelId).map(({ id }) => id)])
  const dependentLevelIds = findSurvivingLinkedDependents(nodes, removed).map(({ id }) => id)
  if (dependentLevelIds.length > 0)
    refuse(
      'level_has_linked_instances',
      `Cannot remove ${levelId} because linked level(s) [${dependentLevelIds.join(', ')}] depend on it. Detach with detach_level_instance or delete those linked levels first.`,
      { levelId, dependentLevelIds },
    )

  const currentIndex = siblingLevelIds.indexOf(levelId)
  const fallbackLevelId =
    siblingLevelIds[currentIndex - 1] ?? siblingLevelIds[currentIndex + 1] ?? null

  const changes: SceneChanges = { delete: [levelId] }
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
