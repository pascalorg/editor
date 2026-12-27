import type { NodeEditContribution } from '../definition-contributions'
import { pipeTrapParametrics } from './parametrics'
import type { PipeTrapNode } from './schema'

export const pipeTrapEditContribution: NodeEditContribution<typeof PipeTrapNode> = {
  snapProfile: 'item',
  parametrics: pipeTrapParametrics,
  placement: {
    goesOn: [{ facing: 'up', takes: 'load', carries: false }],
    pose: 'vertical',
    parent: 'level',
    snapTo: ['axis', 'port'],
  },
}
