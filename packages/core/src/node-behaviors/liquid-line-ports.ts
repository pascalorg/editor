import type { AnyNode } from '../schema/types'
import { runEndpointPorts } from '../services/ports/geometry'
import type { PortDeclaration } from './ports'
export const liquidLinePorts: PortDeclaration<Extract<AnyNode, { type: 'liquid-line' }>> = {
  role: 'run',
  ports: (node) => runEndpointPorts(node, node.diameter, 'refrigerant'),
}
