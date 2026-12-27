import type { DuctSegmentNode } from '../schema/nodes/duct-segment'
import { runEndpointPorts } from '../services/ports/geometry'
import { ductPortDiameterM } from '../services/ports/profile'
import type { PortDeclaration } from './ports'
export const ductSegmentPorts: PortDeclaration<DuctSegmentNode> = {
  role: 'run',
  ports: (node) => runEndpointPorts(node, ductPortDiameterM(node), node.system),
}
