import type { NodeEditContribution } from '../definition-contributions'
import { blockContextualHelp } from './contextual-help'
import { blockPaint } from './paint'
import { blockParametrics } from './parametrics'
import type { BlockNode } from './schema'

export const blockEditContribution: NodeEditContribution<typeof BlockNode> = {
  placement: {
    goesOn: [{ facing: 'up', takes: 'load' }],
    pose: 'vertical',
    parent: 'level',
    snapTo: ['axis'],
  },
  snapProfile: 'structural',
  extensions: {
    'pascal:editor/contextual-help': blockContextualHelp,
  },
  capabilities: {
    paint: blockPaint,
  },
  parametrics: blockParametrics,
  affordanceTools: {
    selection: () => import('./selection'),
  },
  preview: () => import('./preview'),
}
