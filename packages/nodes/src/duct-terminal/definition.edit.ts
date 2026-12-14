import type { NodeEditContribution } from '../definition-contributions'
import { ductTerminalParametrics } from './parametrics'
import type { DuctTerminalNode } from './schema'

export const ductTerminalEditContribution: NodeEditContribution<typeof DuctTerminalNode> = {
  snapProfile: 'item',
  parametrics: ductTerminalParametrics,
  placement: {
    family: 'place-on-surface',
    placedFields: (node) => ({
      mount:
        node.surfaceBinding?.feature === 'underside'
          ? 'ceiling'
          : node.surfaceBinding?.feature === 'a' || node.surfaceBinding?.feature === 'b'
            ? 'wall'
            : node.surfaceBinding
              ? 'floor'
              : node.mount,
    }),
    options: {
      surfaces: ['floor', 'wall', 'ceiling'],
      pose: 'normal',
      parent: 'level',
      snapTo: ['axis', 'port'],
    },
  },
}
