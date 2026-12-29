import {
  type AnyNodeId,
  planRampCreation,
  planRampEdit,
  RampNode,
  type SceneApi,
} from '@pascal-app/core'
import { terrainWriteRefusal } from '@pascal-app/core/agent-operations'

function applyRampPlan(sceneApi: SceneApi, changes: ReturnType<typeof planRampEdit>) {
  if (!sceneApi.applyChanges) throw new Error('Ramp editing requires atomic scene changes.')
  sceneApi.applyChanges({
    create: changes.create?.map(({ node, parentId }) => ({
      node,
      parentId: parentId as AnyNodeId | undefined,
    })),
    update: changes.update?.map(({ id, data }) => ({ id: id as AnyNodeId, data })),
  })
}

/** Plan first; a refusal leaves both the ramp and the terrain untouched. One write, one undo. */
export function commitRampEdit(sceneApi: SceneApi, id: RampNode['id'], patch: Partial<RampNode>) {
  const current = sceneApi.get<RampNode>(id)
  if (current?.type !== 'ramp') throw new Error('The ramp no longer exists.')
  const next = RampNode.parse({ ...current, ...patch })
  applyRampPlan(sceneApi, planRampEdit(next, sceneApi.nodes()))
}

export function commitRampCreation(sceneApi: SceneApi, node: RampNode) {
  if (!node.parentId) throw new Error('Choose a Site for the ramp.')
  const refusal = terrainWriteRefusal(sceneApi.nodes(), [{ op: 'create', node }])
  if (refusal) throw refusal
  applyRampPlan(sceneApi, planRampCreation(node, sceneApi.nodes()))
}
