// Spike S5: the `GeometryContext` the viewer's `GeometrySystem` hands a definition's `geometry`,
// copied out of `packages/viewer/src/systems/geometry/geometry-system.tsx`, which imports
// `@react-three/fiber` (line 17) and `../../lib/materials` (three/webgpu, three/tsl).
import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  type GeometryContext,
  levelBaseElevationAt,
} from '@pascal-app/core'

// --- copied with edits: packages/viewer/src/systems/geometry/geometry-system.tsx:312-398 ---
export function buildGeometryContext(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  levelData: unknown,
  materials: GeometryContext['materials'],
): GeometryContext {
  const resolve = <N = AnyNode>(id: AnyNodeId): N | undefined => {
    const resolved = nodes[id]
    // spike: `getEffectiveNode` (the editor's live drag overrides) → the saved node.
    return resolved ? (resolved as N) : undefined
  }

  const childIds = (node as unknown as { children?: AnyNodeId[] }).children
  const children: AnyNode[] = Array.isArray(childIds)
    ? childIds.map((cid) => resolve<AnyNode>(cid)).filter((n): n is AnyNode => n !== undefined)
    : []

  const parentId = node.parentId as AnyNodeId | null
  const parent: AnyNode | null = parentId ? (resolve<AnyNode>(parentId) ?? null) : null

  // Siblings = same kind, same parent, excluding self. Walks the parent's
  // children array; falls back to scanning the whole scene if the parent
  // doesn't carry a `children` list (rare — most parents do).
  let siblings: AnyNode[] = []
  if (parent) {
    const parentChildIds = (parent as unknown as { children?: AnyNodeId[] }).children
    if (Array.isArray(parentChildIds)) {
      for (const sid of parentChildIds) {
        if (sid === node.id) continue
        const s = resolve<AnyNode>(sid)
        if (s && s.type === node.type) siblings.push(s)
      }
    } else {
      siblings = Object.values(nodes)
        // spike: `.map(getEffectiveNode)` dropped (live drag overrides).
        .filter((n) => n !== node && n.type === node.type && n.parentId === parentId)
    }
  }

  // The ground under this node, for builders that bake their own vertical
  // origin (`ctx.levelBaseAt`). A closure rather than a scalar because the
  // sample point is the builder's business: a fence samples its own start,
  // and a kind that wanted to drape a span could sample along it. Resolved
  // against the node's level ancestor, so a builder never has to know how
  // the level graph is walked — and gets `0` when it has no level, which is
  // the flat-ground answer those nodes already assumed.
  //
  // Calling it also enrolls the kind in terrain invalidation
  // (`noteLevelBaseConsumer`) — see `terrain-support.ts` for why asking is
  // the registration.
  const levelId = findLevelAncestorId(node.id as AnyNodeId, nodes)
  // spike: `noteLevelBaseConsumer(node.type)` dropped: it enrolls the kind in the editor's
  // terrain invalidation, a module-level registry with nothing to invalidate here.
  const levelBaseAt = (x: number, z: number) =>
    levelId ? levelBaseElevationAt(nodes, levelId, x, z) : 0

  // spike: `surfaceHeightAt` and `supportHeightAt` dropped. They raycast the rendered meshes in
  // `sceneRegistry` (`viewer/src/lib/node-top-surface-height.ts`); no slab builder calls them.
  return {
    resolve,
    children,
    siblings,
    parent,
    levelBaseAt,
    levelData,
    materials,
  }
}
// --- end copy ---
