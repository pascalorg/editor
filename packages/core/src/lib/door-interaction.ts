import { isNativeDoor } from '../schema/element-base-kinds'
import type { DoorNode } from '../schema/nodes/door'
import type { AnyNodeId } from '../schema/types'
import { type DoorInteractiveState, useInteractive } from '../store/use-interactive'
import useScene from '../store/use-scene'
import { isOperationDoorType } from './door-operation'

export const DOOR_SWING_OPEN_ANGLE = Math.PI / 2
export const DOOR_TOGGLE_ANIMATION_MS = 520

export { isOperationDoorType }

type DoorOpenAnimationOptions = {
  persist?: boolean
}

export function getDisplayedDoorValue(
  doorId: AnyNodeId,
  field: keyof DoorInteractiveState,
  nodeValue: number | undefined,
) {
  const interactive = useInteractive.getState()
  const runtimeValue = interactive.doors[doorId]?.[field]
  if (runtimeValue !== undefined) return runtimeValue

  const queuedValue = interactive.doorAnimations[doorId]?.from
  if (queuedValue !== undefined) return queuedValue

  return nodeValue ?? 0
}

function startDoorOpenAnimation(
  doorId: AnyNodeId,
  field: keyof DoorInteractiveState,
  from: number,
  to: number,
  options?: DoorOpenAnimationOptions,
) {
  useInteractive.getState().startDoorAnimation(doorId, {
    field,
    from,
    to,
    startedAt: null,
    durationMs: DOOR_TOGGLE_ANIMATION_MS,
    persist: options?.persist ?? true,
  })
}

/** Resolve the next press from the displayed pose, even partway through a previous run. */
export function getDoorToggleMotion(door: DoorNode) {
  const operation = isOperationDoorType(door.doorType)
  const field = operation ? 'operationState' : 'swingAngle'
  const from = getDisplayedDoorValue(door.id, field, door[field])
  const open = operation ? 1 : DOOR_SWING_OPEN_ANGLE
  return { field, from, to: from >= open / 2 ? 0 : open } as const
}

export function toggleDoorOpenState(doorId: AnyNodeId, options?: DoorOpenAnimationOptions) {
  const node = useScene.getState().nodes[doorId]
  if (!isNativeDoor(node) || node.openingKind === 'opening') return

  const { field, from, to } = getDoorToggleMotion(node)
  startDoorOpenAnimation(doorId, field, from, to, options)
}

export function closeDoorOpenState(doorId: AnyNodeId, options?: DoorOpenAnimationOptions) {
  const node = useScene.getState().nodes[doorId]
  if (!isNativeDoor(node) || node.openingKind === 'opening') return

  if (isOperationDoorType(node.doorType)) {
    const currentOpenAmount = getDisplayedDoorValue(doorId, 'operationState', node.operationState)
    startDoorOpenAnimation(doorId, 'operationState', currentOpenAmount, 0, options)
    return
  }

  const currentSwingAngle = getDisplayedDoorValue(doorId, 'swingAngle', node.swingAngle)
  startDoorOpenAnimation(doorId, 'swingAngle', currentSwingAngle, 0, options)
}

export function openDoorOpenState(doorId: AnyNodeId, options?: DoorOpenAnimationOptions) {
  const node = useScene.getState().nodes[doorId]
  if (!isNativeDoor(node) || node.openingKind === 'opening') return

  if (isOperationDoorType(node.doorType)) {
    const currentOpenAmount = getDisplayedDoorValue(doorId, 'operationState', node.operationState)
    startDoorOpenAnimation(doorId, 'operationState', currentOpenAmount, 1, options)
    return
  }

  const currentSwingAngle = getDisplayedDoorValue(doorId, 'swingAngle', node.swingAngle)
  startDoorOpenAnimation(doorId, 'swingAngle', currentSwingAngle, DOOR_SWING_OPEN_ANGLE, options)
}
