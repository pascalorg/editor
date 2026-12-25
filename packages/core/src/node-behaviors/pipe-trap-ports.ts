import type { AnyNode } from '../schema/types'
import { getPipeTrapPorts } from '../services/ports/geometry'
import type { PortDeclaration } from './ports'
export const pipeTrapPorts: PortDeclaration<Extract<AnyNode, { type: 'pipe-trap' }>> = {
  ports: (node) => getPipeTrapPorts(node),
}
