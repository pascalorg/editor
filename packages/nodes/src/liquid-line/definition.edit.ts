import { pathPointHandles } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { liquidLineParametrics } from './parametrics'
import type { LiquidLineNode } from './schema'

export const liquidLineEditContribution: NodeEditContribution<typeof LiquidLineNode> = {
  drafting: { cancelOnHistoryJump: true },
  snapProfile: 'structural',
  parametrics: liquidLineParametrics,
  placement: {
    family: 'draw-along-path',
    options: { ends: 'ports', vertical: true, closable: false, single: false },
  },
  handles: (node) => pathPointHandles(node, 'path', node.path),
}
