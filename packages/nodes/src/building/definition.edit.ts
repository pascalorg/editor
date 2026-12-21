import type { NodeEditContribution } from '../definition-contributions'
import { buildingParametrics } from './parametrics'
import type { BuildingNode } from './schema'

export const buildingEditContribution: NodeEditContribution<typeof BuildingNode> = {
  snapProfile: 'structural',
  parametrics: buildingParametrics,
}
