import { refuse } from '../agent-tools/refusal'
import { queryNodes } from '../runtime/node-queries'
import { SpawnNode } from '../schema/nodes/spawn'
import type { AgentOperation } from './types'

/** One spawn per level, with replacement and duplicate cleanup in the same transaction. */
export const addSpawn: AgentOperation<SpawnNode> = (nodes, input) => {
  const node = SpawnNode.parse(input)
  if (!node.parentId || nodes[node.parentId]?.type !== 'level')
    refuse('level_not_found', 'Choose a level for the spawn point.')
  return {
    result: { spawnId: node.id, levelId: node.parentId },
    changes: {
      create: [{ node, parentId: node.parentId }],
      delete: queryNodes(nodes, { parentId: node.parentId, type: 'spawn' })
        .filter((other) => other.id !== node.id)
        .map((other) => other.id),
    },
  }
}
