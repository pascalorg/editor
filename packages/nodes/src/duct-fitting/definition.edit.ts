import { keyLabel } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { ductBodyPaint } from '../shared/duct-body-paint'
import { ductFittingHandles } from '../shared/fitting-handles'
import { ductFittingPlacement } from '../shared/fitting-placement'
import { rotateFittingNode } from '../shared/fitting-rotation'
import { ductFittingToolOptions } from '../shared/fitting-tool-options'
import { isPortKind } from '../shared/linked-port'
import { ductFittingParametrics } from './parametrics'
import type { DuctFittingNode } from './schema'

export const ductFittingEditContribution: NodeEditContribution<typeof DuctFittingNode> = {
  snapProfile: 'item',
  capabilities: {
    paint: ductBodyPaint,
  },
  parametrics: ductFittingParametrics,
  placement: ductFittingPlacement,
  handles: ductFittingHandles,
  keyboardActions: {
    r: {
      appliesTo: (node) => isPortKind(node, 'duct-fitting'),
      run: (node) => rotateFittingNode(node, 1),
    },
    t: {
      appliesTo: (node) => isPortKind(node, 'duct-fitting'),
      run: (node) => rotateFittingNode(node, -1),
    },
    axisCycling: true,
  },
  toolOptions: ductFittingToolOptions,
  toolHints: [
    { key: 'Click', label: 'Place fitting' },
    { key: 'Hover a duct end', label: 'Snap onto the run' },
    { key: keyLabel('turn', 'turnBack'), label: 'Rotate ±45°' },
    { key: 'Alt', label: 'Switch rotation axis (Y → X → Z)' },
    { key: 'Esc', label: 'Exit' },
  ],
}
