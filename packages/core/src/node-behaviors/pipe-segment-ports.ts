import type { AnyNode } from '../schema/types'
import { runEndpointPorts } from '../services/ports'
import type { PortDeclaration } from './ports'
export const pipeSegmentPorts: PortDeclaration<Extract<AnyNode, { type: 'pipe-segment' }>> = {
  role: 'run',
  ports: (node) => runEndpointPorts(node, node.diameter, node.system),
}
