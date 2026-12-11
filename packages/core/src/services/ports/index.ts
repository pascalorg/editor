import { portDeclaration } from '../../node-behaviors/ports'
import type { NodePort } from '../../registry/types'
import type { DuctTerminalNode } from '../../schema/nodes/duct-terminal'
import type { PipeTrapNode } from '../../schema/nodes/pipe-trap'
import type { AnyNode } from '../../schema/types'
import { type Point, rotate, transformPorts } from './math'
import { ductPortDiameterIn } from './profile'

export * from './duct-fitting'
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
export type PortNode = Extract<AnyNode, { type: (typeof PORT_NODE_KINDS)[number] }>
export function isPortNode(node: { type: string }): node is PortNode {
  return (PORT_NODE_KINDS as readonly string[]).includes(node.type)
}
export function portDistributionRole(node: AnyNode): 'run' | 'fitting' | undefined {
  return portDeclaration(node)?.role
}
export function getRunPorts(node: Extract<PortNode, { path: unknown }>): NodePort[] {
  return corePorts(node) ?? []
}
export function runEndpointPorts(
  node: Extract<PortNode, { path: unknown }>,
  diameter: number,
  system: string,
): NodePort[] {
  const path = node.path
  if (path.length < 2) return []
  return (
    [
      [0, 1, 'start'],
      [path.length - 1, path.length - 2, 'end'],
    ] as const
  ).map(([i, j, id]): NodePort => {
    const a = path[i]!,
      b = path[j]!
    const d: Point = [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
    const length = Math.hypot(...d)
    return {
      id,
      position: a,
      direction: length < 1e-9 ? [1, 0, 0] : [d[0] / length, d[1] / length, d[2] / length],
      diameter,
      system,
    }
  })
}
export const COLLAR_LENGTH = 0.12
export const terminalSystem = (node: DuctTerminalNode): 'supply' | 'return' =>
  node.terminalType === 'return-grille' ? 'return' : 'supply'
export const collarPortDiameterIn = (node: DuctTerminalNode) =>
  ductPortDiameterIn({
    shape: node.collarShape,
    diameter: node.collarDiameter,
    width: node.collarWidth,
    height: node.collarHeight,
  })
export function getDuctTerminalPorts(node: DuctTerminalNode): NodePort[] {
  const mount: Point = [
    node.mount === 'ceiling' ? Math.PI : node.mount === 'wall' ? Math.PI / 2 : 0,
    0,
    0,
  ]
  return transformPorts(
    [
      {
        id: 'collar',
        position: rotate([0, -COLLAR_LENGTH, 0], mount),
        direction: rotate([0, -1, 0], mount),
        diameter: collarPortDiameterIn(node),
        system: terminalSystem(node),
        shape: node.collarShape,
        width: node.collarWidth,
        height: node.collarHeight,
      },
    ],
    node.position,
    [0, node.rotation, 0],
  )
}
export function localTrapPortPositions(node: PipeTrapNode): { inlet: Point; outlet: Point } {
  const radius = (node.diameter * 0.0254) / 2
  return {
    inlet: [0, radius * (1.6 + 2.6), 0],
    outlet: [radius * 3.2 + Math.max(radius * 3.2, node.armLengthM), radius * 1.6, 0],
  }
}
export function getPipeTrapPorts(node: PipeTrapNode): NodePort[] {
  const p = localTrapPortPositions(node)
  return transformPorts(
    [
      {
        id: 'inlet',
        position: p.inlet,
        direction: [0, 1, 0],
        diameter: node.diameter,
        system: 'waste',
      },
      {
        id: 'outlet',
        position: p.outlet,
        direction: [1, 0, 0],
        diameter: node.diameter,
        system: 'waste',
      },
    ],
    node.position,
    [0, node.rotation, 0],
  )
}
/** Registry-free port evaluation for document, server and agent runtimes. */
export function corePorts(node: AnyNode): NodePort[] | undefined {
  return portDeclaration(node)?.ports(node)
}
