import type { LossGuard } from '../agent-tools/acknowledge'
import { refuse } from '../agent-tools/refusal'
import { planGuardedDeletion } from './deletion-plan'
import type { AgentOperation } from './types'

/** `delete_node`: the editor's Delete, which takes a node with everything under it. */
export const deleteNode: AgentOperation<{ id: string; acknowledge?: LossGuard[] }> = (
  nodes,
  { id, acknowledge },
) => {
  if (!nodes[id]) refuse('node_not_found', `Node not found: ${id}.`, { id })
  const { deletedIds, changes } = planGuardedDeletion(nodes, id, {
    verb: 'delete',
    idField: 'id',
    acknowledge,
  })
  return { result: { deletedIds }, changes }
}
