import { type AnyNode, queryNodes } from '@pascal-app/core'

type Nodes = Readonly<Record<string, AnyNode>>

const known = new WeakMap<Nodes, Map<string, Nodes>>()

function ownNodes(nodes: Nodes, siteId: string): Nodes {
  const childrenOf = new Map<string, string[]>()
  const list = (parentId: string, id: string) => {
    const listed = childrenOf.get(parentId)
    if (listed) listed.push(id)
    else childrenOf.set(parentId, [id])
  }
  for (const node of Object.values(nodes)) {
    if (node.parentId) list(node.parentId, node.id)
    // A default scene says who holds whom in `children` alone.
    if (!('children' in node) || !Array.isArray(node.children)) continue
    for (const id of node.children as unknown[])
      if (typeof id === 'string' && nodes[id] && !nodes[id].parentId) list(node.id, id)
  }
  const own = new Set([siteId])
  for (const id of own) for (const child of childrenOf.get(id) ?? []) own.add(child)
  return Object.fromEntries(Object.entries(nodes).filter(([id]) => own.has(id)))
}

/**
 * A Site and all that stands on it, in scene order: what may open its ground. A scene of one Site is
 * returned as it is. The same record comes back for the same scene, as what is read from it is kept
 * by identity.
 */
export function nodesOfSite(nodes: Nodes, siteId: string): Nodes {
  if (queryNodes(nodes, { type: 'site' }).length < 2) return nodes
  let sites = known.get(nodes)
  if (!sites) {
    sites = new Map()
    known.set(nodes, sites)
  }
  let own = sites.get(siteId)
  if (!own) {
    own = ownNodes(nodes, siteId)
    sites.set(siteId, own)
  }
  return own
}
