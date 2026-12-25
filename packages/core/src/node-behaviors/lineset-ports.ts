import type { AnyNode } from '../schema/types'
import { runEndpointPorts } from '../services/ports/geometry'
import type { PortDeclaration } from './ports'
export const linesetPorts: PortDeclaration<Extract<AnyNode, { type: 'lineset' }>> = {
  role: 'run',
  ports: (node) => runEndpointPorts(node, node.suctionDiameter, 'refrigerant'),
}
