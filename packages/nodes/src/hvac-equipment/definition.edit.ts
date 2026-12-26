import type { NodeEditContribution } from '../definition-contributions'
import { hvacEquipmentParametrics } from './parametrics'
import type { HvacEquipmentNode } from './schema'

export const hvacEquipmentEditContribution: NodeEditContribution<typeof HvacEquipmentNode> = {
  snapProfile: 'item',
  parametrics: hvacEquipmentParametrics,
  placement: {
    goesOn: [{ facing: 'up', takes: 'load', carries: false }],
    pose: 'vertical',
    parent: 'level',
    snapTo: ['axis', 'port'],
  },
}
