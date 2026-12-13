import type { AnyNode } from '../schema/types'
import { getDuctFittingPorts } from '../services/ports'
import type { PortDeclaration } from './ports'
export const ductFittingPorts: PortDeclaration<Extract<AnyNode, { type: 'duct-fitting' }>> = {
  role: 'fitting',
  ports: (node) => getDuctFittingPorts(node),
}
