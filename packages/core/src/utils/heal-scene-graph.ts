import { copyRecord, finishSteps } from '../ingress/steps'
// Repairs scene-graph corruption that pre-dates the source fixes, so existing
// saved scenes still load. Known kinds of damage:
//
//  1. A `children` array containing a non-string entry. The capture wall-merge
//     re-attached a wall-hosted item without minting an id, so `undefined` was
//     pushed into the wall's children — which serializes to `[null]`. The wall
//     schema rejects `null` children, so the whole scene fails to load.
//  2. A zero-length wall (start === end). It renders nothing, but lingers as a
//     junk node and is a foot-gun for snapping/mitering.
//  3. A child referenced by a parent it no longer belongs to: the child's
//     `parentId` points at node B while node A's `children` still lists it
//     (stale leftover from a reparent that didn't clean the old parent). The
//     duplicate reference renders the child twice (duplicate React keys in the
//     2D plan, doubled hosted geometry in 3D). Same-array duplicates are
//     collapsed too.
//  4. A node with a null `parentId` that exactly one parent still claims via
//     `children` (the legacy site-child flatten and the old default-scene
//     assembler both linked children without writing `parentId`). The editor
//     renders the chain through `children`, but the hosted scene authority
//     validates parent/child symmetry and rejects the whole scene.
//
// All are also prevented at the source now; this is the load-time safety net
// for already-saved scenes.

import { constructionBranch, type NodeSchema } from '../schema/construction'
import { AnyNode, nodeKindsOf } from '../schema/types'
import { healScenePlanCoordinatesSteps } from './heal-plan-coordinates'

const ZERO_LENGTH_EPS = 1e-6
const schemas = new Map<string, NodeSchema>(
  AnyNode.options.flatMap((schema) => nodeKindsOf(schema).map((kind) => [kind, schema] as const)),
)
function acceptsChildren(parent: { type?: string; children?: unknown }) {
  if (Array.isArray(parent.children)) return true
  const schema = schemas.get(parent.type ?? '')
  return schema && 'children' in constructionBranch(schema, parent).shape
}

export interface HealSceneResult {
  /** Ids of zero-length walls that were dropped. */
  droppedWallIds: string[]
  nodes: Record<string, unknown>
  repairedCoordinates: number
  /**
   * Ids of nodes whose null `parentId` was repaired to the one parent that
   * still claims them via `children`.
   */
  repairedParentLinkNodeIds: string[]
  repairedChildLinkNodeIds: string[]
  /** Count of invalid non-string (e.g. null) entries removed from `children` arrays. */
  strippedChildRefs: number
  /**
   * Count of child references removed because the child's `parentId` points at
   * a different node (stale reparent leftovers), plus same-array duplicates.
   */
  strippedStaleChildRefs: number
}

function isWallLike(node: unknown): node is { start: [number, number]; end: [number, number] } {
  if (!node || typeof node !== 'object') return false
  const n = node as Record<string, unknown>
  return (
    n.type === 'wall' &&
    Array.isArray(n.start) &&
    Array.isArray(n.end) &&
    typeof n.start[0] === 'number' &&
    typeof n.start[1] === 'number' &&
    typeof n.end[0] === 'number' &&
    typeof n.end[1] === 'number'
  )
}

/**
 * Returns a healed copy of a `nodes` map. Pure — does not mutate `input`.
 * Nodes that need no repair are passed through by reference.
 */
export function healSceneNodes(input: Record<string, unknown>): HealSceneResult {
  return finishSteps(healSceneNodesSteps(input))
}
export function* healSceneNodesSteps(input: Record<string, unknown>) {
  const droppedWallIds: string[] = []
  let repairedCoordinates = 0

  // Pass 1: drop childless zero-length walls. (Only childless ones — a wall
  // carrying a door/window must keep its hosts, degenerate or not.)
  const kept: Record<string, unknown> = {}
  const coordinates = yield* healScenePlanCoordinatesSteps(input)
  for (const id in coordinates) {
    yield
    if (!Object.hasOwn(coordinates, id)) continue
    const node = coordinates[id]!
    if (node !== input[id]) repairedCoordinates += 1
    if (isWallLike(node)) {
      const children = (node as { children?: unknown }).children
      const childless = !Array.isArray(children) || children.length === 0
      const dx = node.end[0] - node.start[0]
      const dz = node.end[1] - node.start[1]
      if (childless && Math.hypot(dx, dz) <= ZERO_LENGTH_EPS) {
        droppedWallIds.push(id)
        continue
      }
    }
    kept[id] = node
  }

  const dropped = new Set(droppedWallIds)
  let strippedChildRefs = 0
  let strippedStaleChildRefs = 0

  // Pass 2: clean `children` arrays — drop invalid non-string entries (the
  // `[null]` bug), references to walls we just removed, same-array duplicates,
  // and stale references whose child's `parentId` names a different parent.
  // Legacy sites embedded full child objects; keep those for migrateNodes to
  // flatten after healing instead of disconnecting the entire building.
  const cleanedNodes: Record<string, unknown> = {}
  for (const id in kept) {
    yield
    if (!Object.hasOwn(kept, id)) continue
    const node = kept[id]!
    const children = (node as { children?: unknown })?.children
    if (Array.isArray(children)) {
      const seen = new Set<string>()
      const keep = (child: unknown) => {
        const embeddedSiteChildId =
          (node as { type?: unknown }).type === 'site' &&
          child &&
          typeof child === 'object' &&
          typeof (child as { id?: unknown }).id === 'string'
            ? (child as { id: string }).id
            : null
        if (embeddedSiteChildId) {
          if (seen.has(embeddedSiteChildId)) {
            strippedStaleChildRefs++
            return false
          }
          seen.add(embeddedSiteChildId)
          return true
        }
        if (typeof child !== 'string' || dropped.has(child)) {
          strippedChildRefs++
          return false
        }
        if (seen.has(child)) {
          strippedStaleChildRefs++
          return false
        }
        seen.add(child)
        const childNode = kept[child] as { parentId?: unknown } | undefined
        if (childNode && typeof childNode.parentId === 'string' && childNode.parentId !== id) {
          strippedStaleChildRefs++
          return false
        }
        return true
      }
      const cleaned = []
      for (const child of children) {
        yield
        if (keep(child)) cleaned.push(child)
      }
      if (cleaned.length !== children.length) {
        cleanedNodes[id] = { ...(node as Record<string, unknown>), children: cleaned }
        continue
      }
    }
    cleanedNodes[id] = node
  }

  // Pass 3: repair null parent links (`repairClaimedParentLinks`), then the hosts' reverse links.
  const { nodes: parented, repairedParentLinkNodeIds } =
    yield* repairClaimedParentLinksSteps(cleanedNodes)
  const { nodes, repairedChildLinkNodeIds: relinked } = yield* repairHostChildLinksSteps(parented)
  const repairedChildLinkNodeIds = relinked

  return {
    nodes,
    repairedCoordinates,
    droppedWallIds,
    strippedChildRefs,
    strippedStaleChildRefs,
    repairedParentLinkNodeIds,
    repairedChildLinkNodeIds,
  }
}

/**
 * The reverse of `repairClaimedParentLinks`: a level stored without `children` gets the nodes that
 * name it, in the order the scene holds them; then a node whose `parentId` names a host that does
 * not list it is added to that host's `children`, by id. Reachability follows children, so a node
 * kept by its parentId needs its host's link before authority validation; and a reader of
 * `children` (a wall's doors) sees every child. Pure: hosts that need no repair are passed through
 * by reference.
 */
export function repairHostChildLinks(input: Record<string, unknown>): {
  nodes: Record<string, unknown>
  repairedChildLinkNodeIds: string[]
} {
  return finishSteps(repairHostChildLinksSteps(input))
}

function* repairHostChildLinksSteps(input: Record<string, unknown>) {
  const nodes = yield* copyRecord(input)
  const missing = new Map<string, string[]>()
  const listed = new Map<string, Set<string>>()
  const repaired = new Set<string>()
  for (const id in nodes) {
    yield
    const node = nodes[id] as { type?: string; children?: unknown } | null
    if (node?.type === 'level' && !Array.isArray(node.children)) {
      repaired.add(id)
      missing.set(id, [])
    } else if (Array.isArray(node?.children)) {
      const ids = new Set<string>()
      for (const child of node.children) {
        yield
        ids.add(typeof child === 'string' ? child : child?.id)
      }
      listed.set(id, ids)
    }
  }
  for (const id in nodes) {
    yield
    const parentId = (nodes[id] as { parentId?: unknown })?.parentId
    if (typeof parentId !== 'string' || parentId === id || listed.get(parentId)?.has(id)) continue
    const parent = nodes[parentId] as { type?: string; children?: unknown } | undefined
    if (!parent || !acceptsChildren(parent)) continue
    const ids = missing.get(parentId) ?? []
    ids.push(id)
    missing.set(parentId, ids)
  }
  for (const [id, ids] of missing) {
    yield
    const parent = nodes[id] as { children?: unknown }
    // Levels saved without an order use scene order. Only otherwise missing links sort by id.
    if (!repaired.has(id)) ids.sort((a, b) => a.localeCompare(b))
    const listed: unknown[] = Array.isArray(parent.children) ? parent.children : []
    nodes[id] = { ...parent, children: listed.concat(ids) }
    repaired.add(id)
  }
  return { nodes, repairedChildLinkNodeIds: [...repaired] }
}

/**
 * Pass 3 of `healSceneNodes`, on its own for loaders that must not run the
 * other repairs: a node with a null `parentId` that exactly one parent claims
 * via `children` gets that `parentId`. Legacy writers (the hosted MCP's
 * default scene until 2026-10) linked `children` without writing `parentId`.
 * Embedded legacy site children claim by their `id`, so the flattened node is
 * repaired too. Pure: nodes that need no repair are passed through by reference.
 */
export function repairClaimedParentLinks(input: Record<string, unknown>): {
  nodes: Record<string, unknown>
  repairedParentLinkNodeIds: string[]
} {
  return finishSteps(repairClaimedParentLinksSteps(input))
}
export function* repairClaimedParentLinksSteps(input: Record<string, unknown>) {
  const nodes = yield* copyRecord(input)
  const claimantsByChildId = new Map<string, string[]>()
  for (const id in nodes) {
    yield
    if (!Object.hasOwn(nodes, id)) continue
    const node = nodes[id]!
    const children = (node as { children?: unknown })?.children
    if (!Array.isArray(children)) continue
    for (const child of children) {
      yield
      const childId =
        typeof child === 'string'
          ? child
          : child && typeof child === 'object' && typeof (child as { id?: unknown }).id === 'string'
            ? (child as { id: string }).id
            : null
      if (!(childId && childId in nodes)) continue
      const claimants = claimantsByChildId.get(childId) ?? []
      claimants.push(id)
      claimantsByChildId.set(childId, claimants)
    }
  }

  const repairedParentLinkNodeIds: string[] = []
  for (const id in nodes) {
    yield
    if (!Object.hasOwn(nodes, id)) continue
    const node = nodes[id]!
    if (!node || typeof node !== 'object') continue
    if ((node as { parentId?: unknown }).parentId != null) continue
    const claimants = claimantsByChildId.get(id)
    if (claimants?.length !== 1 || claimants[0] === id) continue
    nodes[id] = { ...(node as Record<string, unknown>), parentId: claimants[0] }
    repairedParentLinkNodeIds.push(id)
  }
  return { nodes, repairedParentLinkNodeIds }
}
