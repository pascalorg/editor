import type { AnyNode } from '../schema/types'
import { getDuctTerminalPorts } from '../services/ports/geometry'
import type { PortDeclaration } from './ports'
export const ductTerminalPorts: PortDeclaration<Extract<AnyNode, { type: 'duct-terminal' }>> = {
  ports: (node) => getDuctTerminalPorts(node),
}
