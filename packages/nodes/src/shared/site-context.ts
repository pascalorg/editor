import {
  type AnyNode,
  type AnyNodeId,
  type GeometryContext,
  SITE_GROUND_DEPENDENCY_TYPES,
} from '@pascal-app/core'

const SITE_LANDSCAPE_DEPENDENCY_TYPES = new Set<string>([
  ...SITE_GROUND_DEPENDENCY_TYPES,
  'planting',
  'rock',
  'lawn',
  'hedge',
])

/** Minimal JSON node slice for site-hosted ground, obstacle, and elevation queries. */
export function collectSiteLandscapeNodes(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): Record<string, AnyNode> {
  const slice: Record<string, AnyNode> = { [node.id]: node }
  const site = node.parentId ? nodes[node.parentId] : undefined
  if (site?.type !== 'site') return slice
  const pending: AnyNode[] = [site]
  const visited = new Set<string>()
  while (pending.length) {
    const current = pending.pop()!
    if (visited.has(current.id)) continue
    visited.add(current.id)
    if (SITE_LANDSCAPE_DEPENDENCY_TYPES.has(current.type) || current.id === node.id) {
      slice[current.id] = current
    }
    if ('children' in current && Array.isArray(current.children)) {
      for (const childId of current.children) {
        const child = nodes[childId]
        if (child) pending.push(child)
      }
    }
  }
  return slice
}

/** Geometry and export callers can supply either a snapshot or a resolver. */
export function siteContextNodes(
  node: AnyNode,
  ctx?: Partial<GeometryContext>,
): Record<string, AnyNode> {
  const nodes: Record<string, AnyNode> = { ...ctx?.sceneNodes, [node.id]: node }
  const site = ctx?.parent?.type === 'site' ? ctx.parent : undefined
  if (site) {
    const pending: AnyNode[] = [site]
    const visited = new Set<string>()
    while (pending.length) {
      const current = pending.pop()!
      if (visited.has(current.id)) continue
      visited.add(current.id)
      nodes[current.id] = current
      if ('children' in current && Array.isArray(current.children)) {
        for (const id of current.children) {
          const child = ctx?.resolve?.(id as AnyNodeId)
          if (child) pending.push(child)
        }
      }
    }
  }
  return nodes
}

export function belongsToSite(
  node: AnyNode,
  siteId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  let parentId = node.parentId
  const visited = new Set<string>([node.id])
  while (parentId && !visited.has(parentId)) {
    if (parentId === siteId) return true
    visited.add(parentId)
    parentId = nodes[parentId]?.parentId ?? null
  }
  return false
}
