import type { AnyNode } from '../schema/types'
import { ductPortDiameterIn, runEndpointPorts } from '../services/ports'
import type { PortDeclaration } from './ports'
export const ductSegmentPorts: PortDeclaration<Extract<AnyNode, { type: 'duct-segment' }>> = {
  role: 'run',
  ports: (node) => runEndpointPorts(node, ductPortDiameterIn(node), node.system),
}
