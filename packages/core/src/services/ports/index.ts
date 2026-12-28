import { portDeclaration } from '../../node-behaviors/ports'
import type { NodePort } from '../../registry/types'
import { isGeneralElement } from '../../schema/element-classes'
import type { AnyNode } from '../../schema/types'

export * from './duct-fitting'
export * from './geometry'
export * from './hvac-equipment'
export * from './pipe-fitting'
export * from './profile'
export const PORT_NODE_KINDS = [
  'pipe-segment',
  'duct-segment',
  'pipe-fitting',
  'duct-fitting',
  'lineset',
  'liquid-line',
  'duct-terminal',
  'hvac-equipment',
  'pipe-trap',
] as const
export type PortNode = Extract<
  AnyNode,
  { type: (typeof PORT_NODE_KINDS)[number]; shapeSource: { kind: 'native' } }
>
export function isPortNode(node: { type: string }): node is PortNode {
  return !isGeneralElement(node) && (PORT_NODE_KINDS as readonly string[]).includes(node.type)
}
export function portDistributionRole(node: AnyNode): 'run' | 'fitting' | undefined {
  return portDeclaration(node)?.role
}
export function getRunPorts(node: Extract<PortNode, { path: unknown }>): NodePort[] {
  return corePorts(node) ?? []
}
/** Registry-free port evaluation for document, server and agent runtimes. */
export function corePorts(node: AnyNode): NodePort[] | undefined {
  return portDeclaration(node)?.ports(node)
}
