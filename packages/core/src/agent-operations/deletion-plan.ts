import type { Guard } from '../agent-tools/acknowledge'
import { refuse } from '../agent-tools/refusal'
import { findSurvivingLinkedDependents } from '../lib/level-instance'
import { planRampGroundRelease, requireRampChangeBudget } from '../lib/ramp-terrain'
import { applySceneChanges, mergeSceneChanges } from './apply-changes'
import { guardSceneLoss } from './scene-loss'
import { descendantsOf } from './scene-queries'
import type { SceneChanges, SceneNodes } from './types'

/**
 * Deleting a node with everything under it, as `delete_node` and `remove_level` both do: refused
 * while a linked level that stays shows it, and until the lights and terrain it takes are
 * acknowledged. A ramp gives back the ground it shaped, unless its Site goes with it.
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
  let working = nodes
  const releases: SceneChanges[] = []
  for (const removedId of deletedIds) {
    const node = nodes[removedId]
    if (node?.type !== 'ramp' || deletedIds.includes(node.terrainEffect?.site.target ?? ''))
      continue
    const release = planRampGroundRelease(node, working)
    releases.push(release)
    working = applySceneChanges(working, release)
  }
  const changes: SceneChanges = releases.length
    ? mergeSceneChanges([...releases, { delete: [id] }])
    : { delete: [id] }
  if (releases.length) requireRampChangeBudget(changes, nodes)
  guardSceneLoss(nodes, (scene) => applySceneChanges(scene, changes), acknowledge)
  return { deletedIds, changes }
}
