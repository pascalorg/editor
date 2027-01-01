import {
  type AnyNode,
  type DoorNode,
  getDisplayedDoorValue,
  isNativeDoor,
  useInteractive,
} from '@pascal-app/core'
import type { Garage } from '@pascal-app/viewer'

/** The garage that a door closes: one with panels that move, not a bare opening. */
export function doorGarage(node: AnyNode): Garage | null {
  if (!isNativeDoor(node) || node.openingKind === 'opening') return null
  if (!node.doorType?.startsWith('garage-')) return null
  const { id, width, height, operationState }: DoorNode = node
  const shown = () => getDisplayedDoorValue(id, 'operationState', operationState)
  return {
    width,
    height,
    opened() {
      const moving = useInteractive.getState().doorAnimations[id]
      return moving?.to === 1 ? 1 : moving ? Math.min(shown(), 1 - Number.EPSILON) : shown()
    },
    open(durationMs) {
      useInteractive.getState().startDoorAnimation(id, {
        field: 'operationState',
        from: shown(),
        to: 1,
        startedAt: null,
        durationMs,
        persist: false,
      })
    },
    giveBack() {
      const interactive = useInteractive.getState()
      interactive.cancelDoorAnimation(id)
      interactive.removeDoorOpenState(id)
    },
  }
}
