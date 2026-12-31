import {
  type AnyNode,
  type AnyNodeId,
  evaluateSurface,
  nodeRegistry,
  opensHost,
  type ParamAction,
  placementNeeds,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { worldBounds } from '@pascal-app/viewer'
import { Vector3 } from 'three'
import { steppedRotation } from '../components/tools/item/placement-math'
import { placementOf } from './drawing-outline-extension'
import { documentFrameMatrix } from './handle-frame'
import { triggerSFX } from './sfx-bus'

/** SFX event fired by every R/T flip, open, or rotate step across editing, placement, and move. */
export const ROTATION_KEY_SFX = 'sfx:item-rotate' as const

export function playRotationKeySFX() {
  triggerSFX(ROTATION_KEY_SFX)
}

/** The node's yaw, when it stores one (a number or the Y of an Euler tuple). */
export function nodeYaw(node: AnyNode): number | null {
  if ('surfaceBinding' in node && node.surfaceBinding?.pose === 'normal')
    return node.surfaceRotation ?? 0
  const rotation = (node as { rotation?: unknown }).rotation
  if (typeof rotation === 'number') return rotation
  if (Array.isArray(rotation) && typeof rotation[1] === 'number') return rotation[1]
  return null
}

/** R on this node is a verb that is not a turn (flip a door, open a skylight). */
export function ownsRotationKey(node: AnyNode): boolean {
  const r = nodeRegistry.forNode(node)?.keyboardActions?.r
  return r?.verb !== undefined && r.appliesTo(node)
}

/**
 * A node turns freely (R/T steps, the rotate gizmo) when it stores a yaw and R
 * is not a flip or open verb on it. One key never has two meanings on one object: a node
 * that flips or opens on R never turns on R/T or a rotate handle.
 */
export function isFreeRotatable(node: AnyNode): boolean {
  if ('surfaceBinding' in node && node.surfaceBinding?.pose === 'normal') {
    const binding = node.surfaceBinding
    const nodes = useScene.getState().nodes
    const host = nodes[binding.target]
    if (
      host &&
      Math.abs(
        evaluateSurface(host, binding.feature, binding.u, binding.v, (id) => nodes[id]).axes[1][1],
      ) < 0.1
    )
      return false
  }
  const needs = placementNeeds(placementOf(nodeRegistry.forNode(node)), node)
  const constrained =
    opensHost(needs) || (needs.length > 0 && needs.every(({ dim }) => dim === 'curve'))
  return !constrained && nodeYaw(node) !== null && !ownsRotationKey(node)
}

/**
 * Where the node turns, in its parent's XZ frame; null is its origin. Only a
 * kind declaring `rotatable.pivot: 'bounds'` turns about its rendered bounds'
 * centre, read once per gesture, never per frame.
 */
export function rotationPivot(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): readonly [number, number] | null {
  if (nodeRegistry.forNode(node)?.capabilities?.rotatable?.pivot !== 'bounds') return null
  const object = sceneRegistry.nodes.get(node.id as AnyNodeId)
  if (!object) return null
  const box = worldBounds(object)
  if (box.isEmpty()) return null
  const centre = box.getCenter(new Vector3())
  centre.applyMatrix4(
    documentFrameMatrix(node.parentId, nodes as Readonly<Record<AnyNodeId, AnyNode>>).invert(),
  )
  return [centre.x, centre.z]
}

/** The patch that sets the node's yaw, keeping `pivot` (parent XZ) in place. */
export function yawPatch(
  node: AnyNode,
  yaw: number,
  pivot: readonly [number, number] | null,
): Partial<AnyNode> {
  if ('surfaceBinding' in node && node.surfaceBinding?.pose === 'normal')
    return { surfaceRotation: yaw }
  const rotation = (node as { rotation?: unknown }).rotation
  const nextRotation = Array.isArray(rotation) ? [rotation[0], yaw, rotation[2]] : yaw
  const position = (node as { position?: unknown }).position
  const current = nodeYaw(node)
  if (!pivot || current === null || !Array.isArray(position))
    return { rotation: nextRotation } as Partial<AnyNode>
  // Rotation about +Y by d maps (x, z) to (x cos d + z sin d, −x sin d + z cos d).
  const d = yaw - current
  const dx = position[0] - pivot[0]
  const dz = position[2] - pivot[1]
  return {
    rotation: nextRotation,
    position: [
      pivot[0] + dx * Math.cos(d) + dz * Math.sin(d),
      position[1],
      pivot[1] - dx * Math.sin(d) + dz * Math.cos(d),
    ],
  } as Partial<AnyNode>
}

/** One turn of the node, however it is asked for: to the next 45° from where it stands. */
export function turnPatch<N extends AnyNode>(
  node: N,
  direction: -1 | 1,
  nodes: Readonly<Record<string, AnyNode>> = useScene.getState().nodes,
): Partial<N> {
  return yawPatch(
    node,
    steppedRotation(nodeYaw(node) ?? 0, direction),
    rotationPivot(node, nodes),
  ) as Partial<N>
}

/**
 * The −45° and +45° buttons of an inspector: T and R by another name. `write` says what turns
 * (a flight turns its stair) and how it is stored (a roof is seated again where it lands).
 */
export function turnActions<N extends AnyNode>(
  write: (node: N, turned: <T extends AnyNode>(node: T) => Partial<T>) => void,
): ParamAction<N>[] {
  return ([-1, 1] as const).map((direction) => ({
    label: direction < 0 ? '-45°' : '+45°',
    onClick: (node) => {
      playRotationKeySFX()
      write(node, (subject) => turnPatch(subject, direction))
    },
  }))
}

export type RotationKeyCommand =
  | { kind: 'action'; run: () => void }
  | { kind: 'rotate'; patch: Partial<AnyNode> }
  | { kind: 'none' }

/**
 * What R or T does to one selected node: the kind's action when it applies;
 * nothing when R is a flip/open verb but this key has none (T on a door, a
 * wall-mounted object, a skylight that does not open); otherwise a turn that
 * rounds to the nearest 45° and steps one 45° increment about the pivot.
 * Null when the node has no yaw to turn.
 */
export function resolveRotationKey(
  node: AnyNode,
  key: 'r' | 't',
  nodes: Readonly<Record<string, AnyNode>>,
): RotationKeyCommand | null {
  const action = nodeRegistry.forNode(node)?.keyboardActions?.[key]
  if (action?.appliesTo(node)) return { kind: 'action', run: () => action.run(node) }
  if (!isFreeRotatable(node)) return { kind: 'none' }
  if (nodeYaw(node) === null) return null
  return { kind: 'rotate', patch: turnPatch(node, key === 'r' ? 1 : -1, nodes) }
}
