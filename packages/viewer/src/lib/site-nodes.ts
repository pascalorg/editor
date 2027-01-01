import { type AnyNode, nodeRecordVersion, queryNodes } from '@pascal-app/core'

type Nodes = Readonly<Record<string, AnyNode>>

const known = new WeakMap<Nodes, { version: number; sites: Map<string, Nodes> }>()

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
 * by identity; but for a plain record, which may be changed in place and not say so, it is read anew.
 */
export function nodesOfSite(nodes: Nodes, siteId: string): Nodes {
  if (queryNodes(nodes, { type: 'site' }).length < 2) return nodes
  const version = nodeRecordVersion(nodes)
  if (version === undefined) return ownNodes(nodes, siteId)
  let kept = known.get(nodes)
  if (!kept || kept.version !== version) {
    kept = { version, sites: new Map() }
    known.set(nodes, kept)
  }
  let own = kept.sites.get(siteId)
  if (!own) {
    own = ownNodes(nodes, siteId)
    kept.sites.set(siteId, own)
  }
  return own
}

/**
 * The level of one Site that stands for the level shown, which may be another Site's: the level
 * display hides by `level` index alone, in every building. It is the lowest of the Site's own from
 * that index up; null where there is none.
 */
export function shownLevelOfSite(
  own: Nodes,
  nodes: Nodes,
  shownLevelId: string | null | undefined,
): string | null {
  const shown = shownLevelId ? nodes[shownLevelId] : undefined
  if (shown?.type !== 'level') return null
  if (own[shown.id]) return shown.id
  let lowest: { id: string; level: number } | null = null
  for (const node of queryNodes(own, { type: 'level' }))
    if (node.type === 'level' && node.level >= shown.level)
      if (!lowest || node.level < lowest.level) lowest = { id: node.id, level: node.level }
  return lowest?.id ?? null
}
