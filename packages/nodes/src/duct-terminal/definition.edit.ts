import type { NodeEditContribution } from '../definition-contributions'
import { ductTerminalParametrics } from './parametrics'
import type { DuctTerminalNode } from './schema'

export const ductTerminalEditContribution: NodeEditContribution<typeof DuctTerminalNode> = {
  snapProfile: 'item',
  parametrics: ductTerminalParametrics,
  placement: {
    fit: (node, { facing }) =>
      facing
        ? {
            node: {
              ...node,
              mount: facing === 'down' ? 'ceiling' : facing === 'side' ? 'wall' : 'floor',
            },
          }
        : { node },
    goesOn: [
      { facing: 'up', takes: 'load', carries: false },
      { takes: 'fixing', facing: 'side' },
      { takes: 'fixing', facing: 'down' },
    ],
    parent: 'level',
    snapTo: ['axis', 'port'],
  },
}
