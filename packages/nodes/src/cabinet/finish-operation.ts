import { type AnyNode, type AnyNodeId, nodeRegistry, resolveLevelId } from '@pascal-app/core'
import type { AgentOperation, SceneChanges } from '@pascal-app/core/agent-operations'
import { refuse } from '@pascal-app/core/agent-tools'
import { cabinetHostedChildUpdates } from './hosted-resize'
import { cabinetPlacementNotice } from './placement-notice'
import { alignCabinetRun, fitCabinetWallFillers } from './run-finishing'
import { stageSceneEdit } from './stage-edit'

export const finishKitchenRun: AgentOperation<{ runId: string; action: 'align' | 'fill' }> = (
  before,
  input,
) => {
  const run = before[input.runId]
  if (run?.type !== 'cabinet')
    return refuse('cabinet_run_not_found', 'Choose a kitchen run to finish.')
  let refused = false
  const edit = stageSceneEdit(before, (scene) => {
    if (input.action === 'align') alignCabinetRun(run, scene)
    else fitCabinetWallFillers(run, scene)
    const hosted = cabinetHostedChildUpdates(
      before as Record<AnyNodeId, AnyNode>,
      scene.nodes() as Record<AnyNodeId, AnyNode>,
    )
    if (!hosted) refused = true
    else for (const [id, data] of hosted) scene.update(id, data)
  })
  if (refused)
    return refuse(
      'hosted_items_unsupported',
      'Unable to finish while keeping hosted items supported. Move items on the countertop and try again.',
    )
  const changes: SceneChanges = {
    create: edit.create,
    update: edit.update.map(({ id }) => ({ id, data: edit.nodes[id]! })),
    delete: edit.delete,
  }
  return {
    result: {
      runId: run.id,
      action: input.action,
      createdIds: edit.create.map(({ node }) => node.id),
      updatedIds: edit.update.map(({ id }) => id),
    },
    changes,
  }
}

export const checkKitchenClearance: AgentOperation<{ nodeId: string }> = (nodes, input) => {
  const node = nodes[input.nodeId]
  if (node?.type !== 'cabinet' && node?.type !== 'cabinet-module')
    return refuse('cabinet_not_found', 'Choose a kitchen run or module to check.')
  const levelId = resolveLevelId(node, nodes)
  const unavailable = Object.values(nodes).find(
    (candidate) =>
      'position' in candidate &&
      resolveLevelId(candidate, nodes) === levelId &&
      !nodeRegistry.has(candidate.type),
  )
  if (unavailable)
    return refuse(
      'node_capability_unavailable',
      `Load the ${unavailable.type} plugin definitions before checking kitchen clearance.`,
    )
  const notice = cabinetPlacementNotice(node, { nodes })
  return { result: { nodeId: node.id, clear: !notice, warning: notice?.line ?? null } }
}
