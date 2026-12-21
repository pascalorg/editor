import type { NodeEditContribution } from '../definition-contributions'
import { pipeTrapParametrics } from './parametrics'
import type { PipeTrapNode } from './schema'

export const pipeTrapEditContribution: NodeEditContribution<typeof PipeTrapNode> = {
  snapProfile: 'item',
  parametrics: pipeTrapParametrics,
  placement: {
    family: 'place-on-surface',
    options: { surfaces: ['floor'], pose: 'vertical', parent: 'level', snapTo: ['axis', 'port'] },
  },
}
