import type { AnyNode } from '../schema/types'
import { getPipeFittingPorts } from '../services/ports'
import type { PortDeclaration } from './ports'
export const pipeFittingPorts: PortDeclaration<Extract<AnyNode, { type: 'pipe-fitting' }>> = {
  role: 'fitting',
  ports: (node) => getPipeFittingPorts(node),
}
