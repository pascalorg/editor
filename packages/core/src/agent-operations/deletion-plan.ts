import type { Guard } from '../agent-tools/acknowledge'
import { refuse } from '../agent-tools/refusal'
import { findSurvivingLinkedDependents } from '../lib/level-instance'
import { applySceneChanges } from './apply-changes'
import { guardSceneLoss } from './scene-loss'
import { descendantsOf } from './scene-queries'
import type { SceneChanges, SceneNodes } from './types'

/**
 * Deleting a node with everything under it, as `delete_node` and `remove_level` both do: refused
 * while a linked level that stays shows it, and until the lights it takes are acknowledged.
 */
export function planGuardedDeletion(
  nodes: SceneNodes,
  id: string,
  { verb, idField, acknowledge }: { verb: string; idField: string; acknowledge?: readonly Guard[] },
): { deletedIds: string[]; changes: SceneChanges } {
  const deletedIds = [id, ...descendantsOf(nodes, id).map((node) => node.id)]
  const dependentLevelIds = findSurvivingLinkedDependents(nodes, new Set(deletedIds)).map(
    (level) => level.id,
  )
  if (dependentLevelIds.length > 0)
    refuse(
      'level_has_linked_instances',
      `Cannot ${verb} ${id} because linked level(s) [${dependentLevelIds.join(', ')}] depend on it. Detach with detach_level_instance or delete those linked levels first.`,
      { [idField]: id, dependentLevelIds },
    )
  const changes: SceneChanges = { delete: [id] }
  guardSceneLoss(nodes, (scene) => applySceneChanges(scene, changes), acknowledge)
  return { deletedIds, changes }
}
