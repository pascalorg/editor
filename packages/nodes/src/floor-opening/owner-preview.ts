import {
  type AnyNodeDefinition,
  type AnyNodeId,
  editRecord,
  queryNodes,
  rotateXZ,
} from '@pascal-app/core'

const affectedIdsBySnapshot = new WeakMap<object, Map<string, AnyNodeId[]>>()

/** The openings a stair or lift cut redraw on the plan while it is in hand. */
export const ownedOpeningAffectedIds: NonNullable<AnyNodeDefinition['floorplanAffectedIds']> = ({
  nodeId,
  nodes,
}) => {
  let owners = affectedIdsBySnapshot.get(nodes)
  if (!owners) {
    owners = new Map()
    for (const opening of queryNodes(nodes, { type: 'floor-opening' }))
      if (opening.type === 'floor-opening' && opening.ownerId)
        owners.set(opening.ownerId, [...(owners.get(opening.ownerId) ?? []), opening.id])
    affectedIdsBySnapshot.set(nodes, owners)
  }
  return owners.get(nodeId) ?? []
}

const planPose = (node: Record<string, unknown> | undefined) => {
  const position = node?.position
  const turn = node?.rotation
  if (!Array.isArray(position)) return null
  const yaw = Array.isArray(turn) ? turn[1] : turn
  return { x: Number(position[0]), z: Number(position[2]), yaw: typeof yaw === 'number' ? yaw : 0 }
}

/** An opening keeps its place on the stair or lift that is being moved. */
export const openingFollowsOwner: NonNullable<AnyNodeDefinition['floorplanSiblingOverrides']> = ({
  nodeId,
  nodes,
  liveTransforms,
  liveOverrides,
}) => {
  const opening = nodes[nodeId]
  if (opening?.type !== 'floor-opening' || !opening.ownerId) return nodes
  const owner = nodes[opening.ownerId as AnyNodeId]
  const live = { ...liveOverrides.get(opening.ownerId), ...liveTransforms.get(opening.ownerId) }
  const from = planPose(owner)
  const to = planPose({ ...owner, ...live })
  if (!from || !to || (from.x === to.x && from.z === to.z && from.yaw === to.yaw)) return nodes
  const polygon = opening.polygon.map(([x, z]) => {
    const [dx, dz] = rotateXZ(x - from.x, z - from.z, to.yaw - from.yaw)
    return [to.x + dx, to.z + dz] as [number, number]
  })
  const next = editRecord(nodes)
  next[nodeId] = { ...opening, polygon }
  return next
}
