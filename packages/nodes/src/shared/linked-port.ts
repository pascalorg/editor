import {
  type AnyNode,
  type AnyNodeId,
  isPortNode,
  jointHolds,
  linkedPortLinks,
  linkPorts,
  matchingPortLinks,
  type PortNode,
  setPortLink,
} from '@pascal-app/core'
import type { ScenePort } from '@pascal-app/editor/distribution'

export function isPortKind<K extends PortNode['type']>(
  node: { type: string } | undefined | null,
  kind: K,
): node is Extract<PortNode, { type: K }> {
  return node?.type === kind && isPortNode(node)
}

export function linkedScenePorts(
  node: AnyNode,
  port: string,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): ScenePort[] {
  return linkedPortLinks(node, (id) => nodes[id]).flatMap((link) => {
    if (link.port !== port) return []
    const target = nodes[link.target]
    const mate = target && linkPorts(target)?.find((p) => p.id === link.targetPort)
    return target && mate ? [{ ...mate, nodeId: target.id }] : []
  })
}

/** An end that is brought to a connection is joined to it, unless it has its joint; Alt lets go of it. */
export function endpointLinkUpdates(
  before: Record<string, AnyNode>,
  updates: { id: AnyNodeId; data: Partial<AnyNode> }[],
  id: AnyNodeId,
  port: string,
  detached: boolean,
  snap?: { nodeId: AnyNodeId; id: string },
) {
  const nodes = { ...before }
  const result = new Map<AnyNodeId, (typeof updates)[number]>()
  const add = (some: typeof updates) => {
    for (const { id, data } of some) {
      if (nodes[id]) nodes[id] = { ...nodes[id], ...data } as AnyNode
      result.set(id, { id, data: { ...result.get(id)?.data, ...data } as Partial<AnyNode> })
    }
  }
  const write = (target: string, targetPort: string, mode: 'linked' | 'free') =>
    add(setPortLink((key) => nodes[key], id, port, target, targetPort, mode))
  add(updates)
  // What it is joined to comes along; a register or an appliance stays, and is left behind.
  for (const link of matchingPortLinks(before[id]!, (key) => before[key]))
    if (link.port === port && (detached || !jointHolds(id, link, before, nodes)))
      write(link.target, link.targetPort, 'free')
  if (snap) write(snap.nodeId, snap.id, 'linked')
  return [...result.values()]
}
