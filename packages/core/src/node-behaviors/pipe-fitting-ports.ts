import type { PipeFittingNode } from '../schema/nodes/pipe-fitting'
import { getPipeFittingPorts } from '../services/ports/pipe-fitting'
import type { PortDeclaration } from './ports'
export const pipeFittingPorts: PortDeclaration<PipeFittingNode> = {
  role: 'fitting',
  ports: (node) => getPipeFittingPorts(node),
}
