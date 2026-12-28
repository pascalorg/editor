import type { AnyNode } from '../schema/types'
import { getHvacEquipmentPorts } from '../services/ports/hvac-equipment'
import type { PortDeclaration } from './ports'
export const hvacEquipmentPorts: PortDeclaration<Extract<AnyNode, { type: 'hvac-equipment' }>> = {
  ports: (node) => getHvacEquipmentPorts(node),
}
