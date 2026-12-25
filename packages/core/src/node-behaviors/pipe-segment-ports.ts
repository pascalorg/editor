import type { PipeSegmentNode } from '../schema/nodes/pipe-segment'
import { runEndpointPorts } from '../services/ports/geometry'
import type { PortDeclaration } from './ports'
export const pipeSegmentPorts: PortDeclaration<PipeSegmentNode> = {
  role: 'run',
  ports: (node) => runEndpointPorts(node, node.diameter, node.system),
}
