import { nodeRegistry } from '../registry/registry'
import type { SceneApi, SurfacesConfig } from '../registry/types'
import type { ItemNode } from '../schema/nodes/item'
import type { AnyNode, AnyNodeId } from '../schema/types'

/**
 * Maximum depth a node tree can host. Guards items-on-items-on-items chains
 * from growing pathological — pre-Phase-1 the editor had no cap. Set high
 * enough to allow legitimate stacking (chair on platform on truck on floor)
 * while preventing AI/plugin-generated runaway.
 */
export const MAX_HOST_DEPTH = 6

export type Vec3 = readonly [number, number, number]

export type AttachError =
  | { kind: 'self-host'; nodeId: AnyNodeId }
  | { kind: 'cycle'; nodeId: AnyNodeId; hostId: AnyNodeId }
  | { kind: 'depth-exceeded'; depth: number; max: number }
  | { kind: 'host-missing'; hostId: AnyNodeId }

export type AttachResult = { ok: true } | { ok: false; error: AttachError }

/**
 * Validates that attaching `child` to `host` is safe and either returns an
 * actionable error or signals OK. Does NOT mutate the scene — callers apply
 * the patch after a successful check.
 *
 * Rules:
 * - A node cannot host itself.
 * - The hosting chain (child → host → host.parent → ...) must not contain
 *   `child` (cycle prevention).
 * - The resulting chain must not exceed {@link MAX_HOST_DEPTH}.
 */
export function canAttach(childId: AnyNodeId, hostId: AnyNodeId, scene: SceneApi): AttachResult {
  if (childId === hostId) {
    return { ok: false, error: { kind: 'self-host', nodeId: childId } }
  }

  const host = scene.get(hostId)
  if (!host) {
    return { ok: false, error: { kind: 'host-missing', hostId } }
  }

  const child = scene.get(childId)
  if (!child) {
    // No child node yet — likely a placement preview. Allow attach to proceed;
    // the caller is responsible for ensuring child exists before commit.
    return checkDepth(hostId, scene)
  }

  if (wouldCreateHostingCycle(childId, host, scene)) {
    return { ok: false, error: { kind: 'cycle', nodeId: childId, hostId } }
  }

  return checkDepth(hostId, scene)
}

export function wouldCreateHostingCycle(
  childId: string,
  host: Pick<AnyNode, 'id' | 'parentId'>,
  scene: Pick<SceneApi, 'get'>,
): boolean {
  const visited = new Set<string>()
  let cursor: string | null = host.id
  while (cursor) {
    if (cursor === childId || visited.has(cursor)) return true
    visited.add(cursor)
    cursor =
      (scene.get(cursor as AnyNodeId) ?? (cursor === host.id ? host : undefined))?.parentId ?? null
  }
  return false
}

function checkDepth(hostId: AnyNodeId, scene: SceneApi): AttachResult {
  // Count host's own depth (root = 0); attaching adds 1 to the child's depth.
  let depth = 0
  let cursor: AnyNode | undefined = scene.get(hostId)
  while (cursor?.parentId) {
    cursor = scene.get(cursor.parentId as AnyNodeId)
    depth += 1
    if (depth > MAX_HOST_DEPTH) {
      return { ok: false, error: { kind: 'depth-exceeded', depth, max: MAX_HOST_DEPTH } }
    }
  }
  // Child sits one below host.
  if (depth + 1 > MAX_HOST_DEPTH) {
    return { ok: false, error: { kind: 'depth-exceeded', depth: depth + 1, max: MAX_HOST_DEPTH } }
  }
  return { ok: true }
}

/**
 * Returns the surfaces declared by a host's NodeDefinition. Surfaces describe
 * where other nodes can stack/mount — the `top` of a slab, the `sides` of a
 * wall, or a custom callback. Returns null when the host's def declares no
 * surfaces (or no def is registered).
 */
export function getSurface(host: AnyNode): SurfacesConfig | null {
  const def = nodeRegistry.get(host.type)
  return def?.capabilities.surfaces ?? null
}

/**
 * Resolves the stackable top height of a host (e.g. table surface, slab top,
 * stair landing) in the scene `nodes`, which a host's height may read beyond
 * itself (a ceiling is bound by the floor of the storey above). Returns `null`
 * when the host has no `surfaces.top`.
 */
export function getTopSurfaceHeight(host: AnyNode, nodes: Record<string, AnyNode>): number | null {
  const surfaces = getSurface(host)
  if (!surfaces?.top) return null
  const { height } = surfaces.top
  return typeof height === 'function' ? height(host, { nodes }) : height
}

/**
 * Whether `host` can receive a surface-resting (top-stacked) child. A
 * ceiling-mounted item hangs from the ceiling, so its visible "top" is not a
 * usable resting surface — nothing should stack on a ceiling fan. The check
 * reads the instance-level `asset.attachTo` (not the host KIND, which is shared
 * across all items) so a single gate covers every interaction path.
 */
export function canHostOnTop(host: AnyNode): boolean {
  const attachTo = (host as { asset?: { attachTo?: string } }).asset?.attachTo
  return attachTo !== 'ceiling' && !(host as { recipe?: { mounting?: unknown } }).recipe?.mounting
}

/**
 * Pure host-discovery helper. Given a list of candidate hosts (already
 * narrowed by spatial query) and a point, returns the first whose
 * `capabilities.hostable` lists `placedKind` AND whose surface contains the
 * point. The runtime is responsible for providing pre-filtered candidates;
 * this function does not perform spatial queries itself.
 */
export function pickHost(args: {
  point: Vec3
  candidates: readonly AnyNode[]
  placedKind: string
  hitTest?: (host: AnyNode, point: Vec3) => boolean
}): AnyNode | null {
  for (const host of args.candidates) {
    const def = nodeRegistry.get(host.type)
    const hostable = def?.capabilities.hostable
    if (!hostable) continue
    if (!canHostOnTop(host)) continue
    if (args.hitTest && !args.hitTest(host, args.point)) continue
    return host
  }
  return null
}

/**
 * Convenience: clamps a Y coordinate to the top of a host surface, when one
 * is declared. Returns the original Y if the host has no top surface.
 */
export function clampYToHostTop(
  host: AnyNode,
  originalY: number,
  nodes: Record<string, AnyNode>,
): number {
  const top = getTopSurfaceHeight(host, nodes)
  return top == null ? originalY : top
}

export function clearFaceHostItemFields(host: AnyNode | undefined): Partial<ItemNode> {
  const patch: Partial<ItemNode> = {}
  for (const field of (host &&
    nodeRegistry.get(host.type)?.capabilities.faceHost?.clearItemFields) ??
    []) {
    ;(patch as Record<string, unknown>)[field] = undefined
  }
  return patch
}
