import { type AnyNodeId, type MechanismCapability, useInteractive } from '@pascal-app/core'
import { isFenceGateOn } from './walk-pose'

/**
 * A gate's leaves: the walkthrough's E (and the viewer's callout) opens and closes it, without
 * touching the saved `openAngle`. The switch is transient (`useInteractive.mechanisms`), so it
 * never enters undo, autosave or collaboration, and it works in a read-only scene; `walk-pose.ts`
 * swings the leaves to it. In the editor the gate's own button and E save its open angle instead,
 * so the generic action-menu button is left out.
 */
export const fenceGateMechanism: MechanismCapability = {
  verb: 'open',
  icon: 'door',
  actionMenu: false,
  settles: true,
  has: (node) => node.type === 'fence-gate',
  isOn: (node, state) => node.type === 'fence-gate' && isFenceGateOn(node, state),
  set: (node, on) => {
    if (node.type === 'fence-gate') useInteractive.getState().setMechanism(node.id as AnyNodeId, on)
  },
}
