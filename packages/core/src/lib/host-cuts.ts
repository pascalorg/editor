import { nodeRegistry } from '../registry/registry'
import type { CutsContext } from '../registry/types'
import type { AnyNode, CutIntent, CutShape } from '../schema'

export type CutPublisher = (node: AnyNode, context: CutsContext) => CutIntent[]

/** Callers supply indexed candidates. A registered publisher replaces the headless default,
 * including when it returns no cuts (for example, a suppressed placement). */
export function cutsOnHost(
  host: AnyNode,
  child: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  headless?: CutPublisher,
): CutIntent[] {
  const publish = nodeRegistry.forNode(child)?.capabilities.cuts ?? headless
  return publish?.(child, { nodes, host }).filter((cut) => cut.host.nodeId === host.id) ?? []
}

export function throughCut(nodeId: string, surfaceId: string, ring: [number, number][]): CutIntent {
  return { host: { nodeId, surfaceId }, shape: { kind: 'polygon', ring }, depth: 'through' }
}

export function cutRing(shape: CutShape): [number, number][] {
  if (shape.kind === 'polygon') return shape.ring
  return Array.from({ length: 64 }, (_, i) => [
    shape.center[0] + shape.radius * Math.cos((i * Math.PI) / 32),
    shape.center[1] + shape.radius * Math.sin((i * Math.PI) / 32),
  ])
}
