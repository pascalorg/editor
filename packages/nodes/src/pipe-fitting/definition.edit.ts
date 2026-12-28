import { keyLabel } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { pipeFittingHandles } from '../shared/fitting-handles'
import { pipeFittingPlacement } from '../shared/fitting-placement'
import { rotateFittingNode } from '../shared/fitting-rotation'
import { pipeFittingToolOptions } from '../shared/fitting-tool-options'
import { isPortKind } from '../shared/linked-port'
import { pipeFittingQuickActions } from '../shared/mep-fitting-actions'
import { pipeFittingParametrics } from './parametrics'
import type { PipeFittingNode } from './schema'

export const pipeFittingEditContribution: NodeEditContribution<typeof PipeFittingNode> = {
  snapProfile: 'item',
  parametrics: pipeFittingParametrics,
  quickActions: pipeFittingQuickActions,
  quickActionNodeScope: 'level',
  placement: pipeFittingPlacement,
  handles: pipeFittingHandles,
  keyboardActions: {
    r: {
      appliesTo: (node) => isPortKind(node, 'pipe-fitting'),
      run: (node) => rotateFittingNode(node, 1),
    },
    t: {
      appliesTo: (node) => isPortKind(node, 'pipe-fitting'),
      run: (node) => rotateFittingNode(node, -1),
    },
    axisCycling: true,
  },
  toolOptions: pipeFittingToolOptions,
  toolHints: [
    { key: 'Click', label: 'Place fitting' },
    { key: 'Hover a pipe end', label: 'Snap onto the run' },
    { key: keyLabel('turn', 'turnBack'), label: 'Rotate ±45°' },
    { key: 'Alt', label: 'Switch rotation axis (Y → X → Z)' },
    { key: 'Esc', label: 'Exit' },
  ],
}
