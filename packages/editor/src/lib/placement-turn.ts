import { type AnyNode, editRecord, surfaceYaw, worldPoses } from '@pascal-app/core'
import { Euler, Quaternion } from 'three'
import { steppedRotation } from '../components/tools/item/placement-math'

/** A yaw after the turns made with the keys while in hand, in steps of the turn grid. */
export function turnedYaw(yaw: number, turn: number): number {
  const direction = turn > 0 ? 1 : -1
  for (let i = 0; i < Math.abs(turn); i++) yaw = steppedRotation(yaw, direction)
  return yaw
}

/** The node's own rotation with another yaw, in the shape it stores one; {} when it has none. */
export function withYaw(node: AnyNode, yaw: (own: number) => number): Partial<AnyNode> {
  if (!('rotation' in node)) return {}
  const { rotation } = node
  if (Array.isArray(rotation))
    return { rotation: [rotation[0], yaw(rotation[1]), rotation[2]] } as Partial<AnyNode>
  return typeof rotation === 'number' ? ({ rotation: yaw(rotation) } as Partial<AnyNode>) : {}
}

/** What the keys turned a node by while in hand: steps of yaw, or any turn at all. */
export type Turns = { turn?: number; rotationDelta?: readonly [number, number, number, number] }

/** The node's own rotation after those turns; {} when it has none. */
export function turnedBy(node: AnyNode, { turn = 0, rotationDelta }: Turns): Partial<AnyNode> {
  if (!rotationDelta || !('rotation' in node) || !Array.isArray(node.rotation))
    return withYaw(node, (yaw) => turnedYaw(yaw, turn))
  const { x, y, z } = new Euler().setFromQuaternion(
    new Quaternion(...rotationDelta).multiply(
      new Quaternion().setFromEuler(new Euler(...node.rotation)),
    ),
  )
  return { rotation: [x, y, z] } as Partial<AnyNode>
}

/** The yaw that keeps a stored node facing the way it does, once it is in `parentId`. */
export function keptYaw(
  node: AnyNode,
  parentId: string | null,
  nodes: Readonly<Record<string, AnyNode>>,
): number | null {
  if (node.parentId && !nodes[node.parentId]) return null
  const scene = editRecord(nodes)
  scene[node.id] = node
  const poses = worldPoses(scene, { explicitParents: true })
  const from = poses.pose(node.id)
  const to = parentId ? poses.pose(parentId) : null
  return from ? surfaceYaw(from) - (to ? surfaceYaw(to) : 0) : null
}
