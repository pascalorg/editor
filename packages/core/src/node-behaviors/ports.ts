import type { NodePort } from '../registry/types'
import { isGeneralElement } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'
import { ductFittingPorts } from './duct-fitting-ports'
import { ductSegmentPorts } from './duct-segment-ports'
import { ductTerminalPorts } from './duct-terminal-ports'
import { hvacEquipmentPorts } from './hvac-equipment-ports'
import { linesetPorts } from './lineset-ports'
import { liquidLinePorts } from './liquid-line-ports'
import { pipeFittingPorts } from './pipe-fitting-ports'
import { pipeSegmentPorts } from './pipe-segment-ports'
import { pipeTrapPorts } from './pipe-trap-ports'
export type PortDeclaration<N = AnyNode> = {
  role?: 'run' | 'fitting'
  ports: (node: N) => NodePort[]
}
const declarations = {
  'pipe-segment': pipeSegmentPorts,
  'duct-segment': ductSegmentPorts,
  lineset: linesetPorts,
  'liquid-line': liquidLinePorts,
  'pipe-fitting': pipeFittingPorts,
  'duct-fitting': ductFittingPorts,
  'duct-terminal': ductTerminalPorts,
  'hvac-equipment': hvacEquipmentPorts,
  'pipe-trap': pipeTrapPorts,
}
export function portDeclaration(node: AnyNode): PortDeclaration | undefined {
  if (isGeneralElement(node)) return undefined
  return Object.hasOwn(declarations, node.type)
    ? (declarations[node.type as keyof typeof declarations] as PortDeclaration)
    : undefined
}
