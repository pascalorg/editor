import {
  closeDoorOpenState,
  getDisplayedDoorValue,
  isNativeDoor,
  isOperationDoorType,
  type MechanismCapability,
  openDoorOpenState,
} from '@pascal-app/core'
import { scriptedOpening } from '../shared/scripted-opening'

/** A door's leaf: Play opens it and Stop closes it, without touching the saved open state. */
export const doorMechanism: MechanismCapability = {
  verb: 'open',
  icon: 'door',
  has: (node) =>
    isNativeDoor(node) &&
    (node.source ? scriptedOpening.has(node) : node.openingKind !== 'opening'),
  isOn: (node) => {
    if (!isNativeDoor(node)) return false
    if (node.source) return scriptedOpening.isOn(node)
    return isOperationDoorType(node.doorType)
      ? getDisplayedDoorValue(node.id, 'operationState', node.operationState) > 0
      : getDisplayedDoorValue(node.id, 'swingAngle', node.swingAngle) > 0
  },
  set: (node, on) => {
    if (isNativeDoor(node) && node.source) return scriptedOpening.set(node, on)
    return (on ? openDoorOpenState : closeDoorOpenState)(node.id, { persist: false })
  },
}
