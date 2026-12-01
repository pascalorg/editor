import { type AnyNode, type AnyNodeId, nodeRegistry, useLiveTransforms } from '@pascal-app/core'

// Stable string key for a wall endpoint, rounded to 1 mm so floating-point
// drift collapses while distinct corners stay distinct.
function endpointKey(x: number, y: number): string {
  return `${Math.round(x * 1000)},${Math.round(y * 1000)}`
}

/** Maintained once per committed edit, shared by all mounted plan entries. */
export class FloorplanSiblingIndex {
  private junctions = new Map<string, Set<AnyNodeId>>()
  private roofs = new Map<string, Set<AnyNodeId>>()

  update(node: AnyNode | undefined, add: boolean): void {
    if (!node) return
    const entries: [Map<string, Set<AnyNodeId>>, string][] = []
    if (node.type === 'wall') {
      for (const [x, y] of [node.start, node.end])
        entries.push([this.junctions, `${node.parentId}:${endpointKey(x, y)}`])
    } else if (node.type === 'gutter' && node.parentId) entries.push([this.roofs, node.parentId])
    for (const [index, key] of entries) {
      if (add) {
        let ids = index.get(key)
        if (!ids) {
          ids = new Set()
          index.set(key, ids)
        }
        ids.add(node.id)
      } else {
        const ids = index.get(key)
        ids?.delete(node.id)
        if (!ids?.size) index.delete(key)
      }
    }
  }

  wallsAtPoint(parentId: string | null, x: number, y: number): Iterable<AnyNodeId> {
    return this.junctions.get(`${parentId}:${endpointKey(x, y)}`) ?? []
  }

  gutters(roofId: string): Iterable<AnyNodeId> {
    return this.roofs.get(roofId) ?? []
  }
}

// Given the sibling-dependent nodes with a live drag in flight, the set of
// floor-plan geometries that must rebuild this frame. A node's geometry depends
// on more than its own data:
//   - a wall's miters depend on the walls meeting at each of its endpoints, so a
//     dragged wall invalidates the walls at its old AND new junctions, plus its
//     own door/window children (their cuts are drawn into it);
//   - a door/window cut is drawn into its host wall, so it invalidates that wall;
//   - a gutter join depends on sibling gutters under the same roof.
// Everything else stays cached, so dragging one wall/opening rebuilds a handful
// of geometries rather than every wall + opening on the level.
export function computeAffectedSiblingIds(
  liveFlaggedIds: readonly AnyNodeId[],
  nodes: Record<string, AnyNode>,
  liveOverrides: Map<string, Record<string, unknown>>,
  index?: FloorplanSiblingIndex,
): Set<AnyNodeId> {
  const affected = new Set<AnyNodeId>()
  if (liveFlaggedIds.length === 0) return affected

  // Junction map (committed wall endpoint → wall ids), built lazily on first use.
  let junctions: Map<string, AnyNodeId[]> | null = null
  const wallsAtPoint = (x: number, y: number): AnyNodeId[] => {
    if (!junctions) {
      junctions = new Map()
      for (const id in nodes) {
        const n = nodes[id]
        if (n?.type !== 'wall') continue
        const w = n as unknown as { start: [number, number]; end: [number, number] }
        for (const [px, py] of [w.start, w.end]) {
          const key = endpointKey(px, py)
          const arr = junctions.get(key)
          if (arr) arr.push(id as AnyNodeId)
          else junctions.set(key, [id as AnyNodeId])
        }
      }
    }
    return junctions.get(endpointKey(x, y)) ?? []
  }

  for (const id of liveFlaggedIds) {
    const node = nodes[id]
    if (!node) continue
    affected.add(id)
    const def = nodeRegistry.get(node.type)
    const extraAffectedIds = def?.floorplanAffectedIds?.({
      nodeId: id,
      node,
      nodes: nodes as Record<AnyNodeId, AnyNode>,
      liveTransforms: useLiveTransforms.getState().transforms,
      liveOverrides,
    })
    if (extraAffectedIds) {
      for (const extraId of extraAffectedIds) affected.add(extraId)
    }
    if (node.type === 'wall') {
      const w = node as unknown as {
        start: [number, number]
        end: [number, number]
        children?: AnyNodeId[]
      }
      // Use the live (override-merged) endpoints as well as the committed ones,
      // so walls at both the wall's old and new junctions get fresh miters.
      const ov = liveOverrides.get(id) as
        | { start?: [number, number]; end?: [number, number] }
        | undefined
      const points: [number, number][] = [w.start, w.end]
      if (ov?.start) points.push(ov.start)
      if (ov?.end) points.push(ov.end)
      for (const [px, py] of points) {
        for (const wid of index?.wallsAtPoint(node.parentId, px, py) ?? wallsAtPoint(px, py)) {
          if (nodes[wid]?.parentId === node.parentId) affected.add(wid)
        }
      }
      if (Array.isArray(w.children)) {
        for (const cid of w.children) {
          const child = nodes[cid]
          if (child?.type === 'door' || child?.type === 'window') affected.add(cid)
        }
      }
    } else if (node.type === 'door' || node.type === 'window') {
      const hostId = (node as { parentId?: string }).parentId
      if (hostId) affected.add(hostId as AnyNodeId)
      const liveHostId = (liveOverrides.get(id) as { parentId?: string } | undefined)?.parentId
      if (liveHostId) affected.add(liveHostId as AnyNodeId)
    } else if (node.type === 'gutter') {
      const roofId = (node as { parentId?: string }).parentId
      if (roofId) {
        for (const sid of index?.gutters(roofId) ?? Object.keys(nodes)) {
          const s = nodes[sid]
          if (s?.type === 'gutter' && (s as { parentId?: string }).parentId === roofId) {
            affected.add(sid as AnyNodeId)
          }
        }
      }
    }
  }
  return affected
}
