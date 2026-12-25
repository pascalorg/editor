import {
  type AnyNode,
  type AnyNodeId,
  isPortNode,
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

export function endpointLinkUpdates(
  before: Record<string, AnyNode>,
  updates: { id: AnyNodeId; data: Partial<AnyNode> }[],
  id: AnyNodeId,
  port: string,
  detached: boolean,
  snap?: { nodeId: AnyNodeId; id: string },
) {
  const nodes = { ...before }
  const result = new Map(updates.map((u) => [u.id, u]))
  for (const update of updates)
    nodes[update.id] = { ...nodes[update.id], ...update.data } as AnyNode
  const write = (target: string, targetPort: string, mode: 'linked' | 'free') => {
    for (const update of setPortLink((key) => nodes[key], id, port, target, targetPort, mode)) {
      nodes[update.id] = { ...nodes[update.id], ...update.data } as AnyNode
      result.set(update.id, {
        id: update.id,
        data: { ...result.get(update.id)?.data, ...update.data },
      })
    }
  }
  if (detached || snap)
    for (const link of matchingPortLinks(before[id]!, (key) => before[key])) {
      if (link.port === port) write(link.target, link.targetPort, 'free')
    }
  if (snap) write(snap.nodeId, snap.id, 'linked')
  return [...result.values()]
}
