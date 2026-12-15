import { pathPointHandles } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { linesetParametrics } from './parametrics'
import type { LinesetNode } from './schema'

export const linesetEditContribution: NodeEditContribution<typeof LinesetNode> = {
  drafting: { cancelOnHistoryJump: true },
  snapProfile: 'structural',
  parametrics: linesetParametrics,
  placement: {
    family: 'draw-along-path',
    options: { ends: 'ports', vertical: true, closable: false, single: false },
  },
  handles: (node) => pathPointHandles(node, 'path', node.path),
}
