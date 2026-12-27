import type { DuctFittingNode } from '../schema/nodes/duct-fitting'
import { getDuctFittingPorts } from '../services/ports/duct-fitting'
import type { PortDeclaration } from './ports'
export const ductFittingPorts: PortDeclaration<DuctFittingNode> = {
  role: 'fitting',
  ports: (node) => getDuctFittingPorts(node),
}
