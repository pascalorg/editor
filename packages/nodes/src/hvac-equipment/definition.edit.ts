import type { NodeEditContribution } from '../definition-contributions'
import { hvacEquipmentParametrics } from './parametrics'
import type { HvacEquipmentNode } from './schema'

export const hvacEquipmentEditContribution: NodeEditContribution<typeof HvacEquipmentNode> = {
  snapProfile: 'item',
  parametrics: hvacEquipmentParametrics,
  placement: {
    family: 'place-on-surface',
    options: { surfaces: ['floor'], pose: 'vertical', parent: 'level', snapTo: ['axis', 'port'] },
  },
}
