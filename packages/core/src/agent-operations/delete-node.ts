import type { LossGuard } from '../agent-tools/acknowledge'
import { refuse } from '../agent-tools/refusal'
import { findSurvivingLinkedDependents } from '../lib/level-instance'
import { applySceneChanges } from './apply-changes'
import { guardSceneLoss } from './scene-loss'
import { descendantsOf } from './scene-queries'
import type { AgentOperation } from './types'

/** `delete_node`: the editor's Delete, which takes a node with everything under it. */
export const deleteNode: AgentOperation<{ id: string; acknowledge?: LossGuard[] }> = (
  nodes,
  { id, acknowledge },
) => {
  if (!nodes[id]) refuse('node_not_found', `Node not found: ${id}.`, { id })
  const deletedIds = [id, ...descendantsOf(nodes, id).map((node) => node.id)]
  const deletedSet = new Set<string>(deletedIds)
  const dependents = findSurvivingLinkedDependents(nodes, deletedSet)
  if (dependents.length > 0) {
    const dependentLevelIds = dependents.map((level) => level.id)
    refuse(
      'level_has_linked_instances',
      `Cannot delete ${id} because linked level(s) [${dependentLevelIds.join(', ')}] depend on it. Detach with detach_level_instance or delete those linked levels first.`,
      { id, dependentLevelIds },
    )
  }
  const changes = { delete: [id] }
  guardSceneLoss(nodes, (scene) => applySceneChanges(scene, changes), acknowledge)
  return { result: { deletedIds }, changes }
}
