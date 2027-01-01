import {
  type AnyNode,
  type AnyNodeId,
  type PlacementEditPlan,
  planRampCreation,
  planRampEdit,
  RampNode,
  type SceneApi,
  writePlacementEditPlan,
} from '@pascal-app/core'
import { terrainWriteRefusal } from '@pascal-app/core/agent-operations'
import { writeOrSay } from '../shared/refused-edit'

/** Plan first; a refusal leaves both the ramp and the terrain untouched. One write, one undo. */
export function commitRampEdit(sceneApi: SceneApi, id: RampNode['id'], patch: Partial<RampNode>) {
  const current = sceneApi.get<RampNode>(id)
  if (current?.type !== 'ramp') throw new Error('The ramp no longer exists.')
  const next = RampNode.parse({ ...current, ...patch })
  if (!sceneApi.applyChanges) throw new Error('Ramp editing requires atomic scene changes.')
  const changes = planRampEdit(next, sceneApi.nodes())
  sceneApi.applyChanges({
    create: changes.create?.map(({ node, parentId }) => ({
      node,
      parentId: parentId as AnyNodeId | undefined,
    })),
    update: changes.update?.map(({ id, data }) => ({ id: id as AnyNodeId, data })),
  })
}

/** An edit by hand, from the ramp as it is in the scene when it is let go. */
export function editRamp(
  sceneApi: SceneApi,
  id: RampNode['id'],
  edit: (ramp: RampNode) => Partial<RampNode>,
) {
  writeOrSay(() => {
    const current = sceneApi.get<RampNode>(id)
    if (current) commitRampEdit(sceneApi, id, edit(current))
  })
}

/** A new ramp with the ground it cuts and fills. Throws where it cannot be built. */
export function planNewRamp(
  node: RampNode,
  nodes: Readonly<Record<string, AnyNode>>,
): PlacementEditPlan<RampNode> {
  if (!node.parentId) throw new Error('Choose a Site for the ramp.')
  const ramp = RampNode.parse(node)
  const refusal = terrainWriteRefusal(nodes, [{ op: 'create', node: ramp }])
  if (refusal) throw refusal
  const { create = [], update = [] } = planRampCreation(ramp, nodes)
  const placed = create.find((entry) => entry.node.id === ramp.id)
  return {
    node: (placed?.node ?? ramp) as RampNode,
    creates: create
      .filter((entry) => entry !== placed)
      .map(({ node, parentId }) => ({ node, parentId: parentId ?? null })),
    changes: update,
  }
}

export const commitRampCreation = (sceneApi: SceneApi, node: RampNode) =>
  writePlacementEditPlan(sceneApi, planNewRamp(node, sceneApi.nodes()))
