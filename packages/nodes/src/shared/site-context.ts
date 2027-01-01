import {
  type AnyNode,
  type AnyNodeId,
  type GeometryContext,
  isImmutableNodeRecord,
  SITE_GROUND_DEPENDENCY_TYPES,
} from '@pascal-app/core'

const SITE_LANDSCAPE_DEPENDENCY_TYPES = new Set<string>([
  ...SITE_GROUND_DEPENDENCY_TYPES,
  'planting',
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

/**
 * The snapshot of a captured build. The viewport hands its committed record as both `sceneNodes`
 * and `frameNodes`: that captures nothing, and a live stroke is still the builder's to follow.
 */
export function capturedNodes(
  ctx?: Partial<GeometryContext>,
): Readonly<Record<AnyNodeId, AnyNode>> | undefined {
  return ctx?.sceneNodes === ctx?.frameNodes ? undefined : ctx?.sceneNodes
}

/**
 * Geometry and export callers can supply either a snapshot or a resolver. The viewport's frame
 * record is returned as it is when it already holds this node and its Site, so that the reads
 * cached per record (ground, level elevations) are shared by every Site node built from it instead
 * of being recomputed for a copy made per node. Only a committed record is shared: one its owner
 * may still edit in place is walked, as a record without a frame is.
 */
export function siteContextNodes(
  node: AnyNode,
  ctx?: Partial<GeometryContext>,
): Record<string, AnyNode> {
  const captured = capturedNodes(ctx)
  const frame = captured ? undefined : ctx?.frameNodes
  if (
    frame &&
    isImmutableNodeRecord(frame) &&
    ctx?.parent?.type === 'site' &&
    frame[node.id as AnyNodeId] === node &&
    frame[ctx.parent.id] === ctx.parent
  )
    return frame as Record<string, AnyNode>
  const nodes: Record<string, AnyNode> = { ...captured, [node.id]: node }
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
