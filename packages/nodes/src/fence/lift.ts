import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  floorConstructionLift,
  getSlabElevationAtPoint,
  isNativeSlab,
  levelBaseElevationAt,
  liftedManualSlab,
  nodeRegistry,
  type SlabNode,
} from '@pascal-app/core'
import type { FenceNode } from './schema'

/**
 * Elevation (meters above the level plane) a hosted fence stands at.
 *
 * A fence carrying `supportSlabId` is a railing on that slab's walking
 * surface (drawn onto a deck, or placed by a deck preset). The
 * host pins the lift only while it still exists as a slab on the fence's
 * own level — a stale host (deleted slab, reparented fence) silently
 * falls back to the level floor, mirroring the read-path rules of the
 * other `supportSlabId` carriers. Pure so it is unit-testable and
 * callable from the geometry builder with `ctx.resolve`.
 *
 * `levelBase` is what "the level floor" means here — the sculpted ground
 * under the fence (`levelBaseElevationAt`, reached through `ctx.levelBaseAt`
 * in the builder and {@link resolveFenceLiftElevationForNodes} everywhere
 * else), or 0 for a level with no terrain under it. A caller-resolved scalar
 * rather than a terrain lookup inside, so this stays pure and the sample stays
 * at the caller's chosen point; it substitutes for the literal `0` this used to
 * return in every unhosted branch, and nowhere else — a host slab that still
 * exists wins outright, so a railing on a deck pad keeps the pad's elevation
 * instead of following the hillside around it.
 */
export function isValidSelectedNonSlabSurface(
  fence: Pick<FenceNode, 'parentId'> & Partial<Pick<FenceNode, 'surfaceMode'>>,
  surface: AnyNode | undefined,
  hasSampledHeight = false,
): boolean {
  if (fence.surfaceMode !== 'selected' || !surface || surface.type === 'slab') return false
  if (surface.visible === false) return false
  if ((surface.parentId ?? null) !== (fence.parentId ?? null)) return false
  return hasSampledHeight || Boolean(nodeRegistry.get(surface.type)?.capabilities?.surfaces?.top)
}

export function resolveSelectedNonSlabFlatTop(
  surface: AnyNode | undefined,
  nodes: Record<string, AnyNode> = {},
  surfaceNodes: Record<string, AnyNode> = nodes,
): number | null {
  if (!surface || surface.type === 'slab' || surface.visible === false) return null
  const top = nodeRegistry.get(surface.type)?.capabilities?.surfaces?.top
  if (!top || top.supportHeight) return null
  const height =
    typeof top.height === 'function' ? top.height(surface, { nodes: surfaceNodes }) : top.height
  if (typeof height !== 'number' || !Number.isFinite(height)) return null
  const position = (surface as unknown as { position?: number[] }).position
  return (position?.[1] ?? 0) + height + floorConstructionLift(nodes, surface)
}

export function resolveFenceLiftElevation(
  node: Pick<FenceNode, 'supportSlabId' | 'supportSurfaceNodeId' | 'supportOffset' | 'parentId'> &
    Partial<Pick<FenceNode, 'start' | 'surfaceMode'>>,
  resolve: (id: string) => AnyNode | undefined,
  levelBase = 0,
  nodes: Record<string, AnyNode> = {},
  // What the support surface's height reads: wider than `nodes` where it needs the storey above.
  surfaceNodes: Record<string, AnyNode> = nodes,
  point?: readonly [number, number],
): number {
  const offset = node.supportOffset ?? 0
  const selectedMode = node.surfaceMode === 'selected'
  if (node.supportSurfaceNodeId && (!node.supportSlabId || selectedMode)) {
    const surface = resolve(node.supportSurfaceNodeId)
    const top = surface && nodeRegistry.forNode(surface)?.capabilities?.surfaces?.top
    if (
      surface &&
      surface.type !== 'slab' &&
      surface.visible !== false &&
      top &&
      (surface.parentId ?? null) === (node.parentId ?? null)
    ) {
      const height =
        typeof top.height === 'function' ? top.height(surface, { nodes: surfaceNodes }) : top.height
      if (typeof height === 'number' && Number.isFinite(height)) {
        const position = (surface as unknown as { position?: number[] }).position
        return (position?.[1] ?? 0) + height + floorConstructionLift(nodes, surface) + offset
      }
      return levelBase + offset
    }
  }
  const targetSlabId = selectedMode
    ? (node.supportSurfaceNodeId ?? node.supportSlabId)
    : (node.supportSlabId ?? node.supportSurfaceNodeId)
  if (!targetSlabId) return levelBase + offset
  let host = resolve(targetSlabId)
  if (
    selectedMode &&
    (!isNativeSlab(host) || (host.parentId ?? null) !== (node.parentId ?? null)) &&
    node.supportSlabId &&
    node.supportSlabId !== targetSlabId
  ) {
    host = resolve(node.supportSlabId)
  }
  if (!isNativeSlab(host) || (host.parentId ?? null) !== (node.parentId ?? null)) {
    return levelBase + offset
  }
  const samplePoint = point ?? node.start
  const elevation = samplePoint
    ? getSlabElevationAtPoint(host as SlabNode, samplePoint[0], samplePoint[1])
    : (host as SlabNode).elevation
  return (Number.isFinite(elevation) ? elevation : 0) + offset
}

/**
 * {@link resolveFenceLiftElevation} against a nodes record, with the level base
 * resolved from the terrain under the fence's start point — the same anchor the
 * geometry builder samples, so a handle, a snap guide and the rendered rail all
 * agree about where the ground is.
 *
 * Exists so the callers that already hold the whole scene (handles via
 * `sceneApi.nodes()`, the dependency tracker, the editor's elevation guides)
 * don't each re-derive the level walk and the sample point. The builder keeps
 * using the pure form, since `GeometryContext` deliberately exposes the ground
 * as a closure rather than the store.
 */
export function resolveFenceLiftElevationForNodes(
  node: Pick<
    FenceNode,
    'id' | 'start' | 'supportSlabId' | 'supportSurfaceNodeId' | 'supportOffset' | 'parentId'
  > &
    Partial<Pick<FenceNode, 'surfaceMode'>>,
  nodes: Record<string, AnyNode>,
  point: readonly [number, number] = node.start,
): number {
  const levelId = findLevelAncestorId(node.id as AnyNodeId, nodes)
  const levelBase = levelId ? levelBaseElevationAt(nodes, levelId, point[0], point[1]) : 0
  return resolveFenceLiftElevation(
    node,
    (id) => {
      const host = nodes[id]
      return isNativeSlab(host) ? liftedManualSlab(nodes, host) : host
    },
    levelBase + (nodes[node.id] ? floorConstructionLift(nodes, nodes[node.id]!) : 0),
    nodes,
    nodes,
    point,
  )
}
