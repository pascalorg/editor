import { AgentRefusal } from '../agent-tools/refusal'
import {
  resolveSiteTerrainVersion,
  TERRAIN_V2_KINDS,
  terrainVersionAfter,
  terrainVersionOf,
} from '../lib/terrain-version'
import { queryNodes } from '../runtime/node-queries'
import type { SiteNode } from '../schema/nodes/site'
import { writesOf } from './apply-changes'
import type { AgentOperation, NodeWrite, SceneChanges, SceneNodes } from './types'

/** Tools whose only work is ground a version 1 site cannot hold. Terrain reads serve both versions. */
export const TERRAIN_V2_TOOLS = [
  'add_ramp',
  'add_terrain_break',
  'shape_site_terrain',
  'carve_terrain_pad',
  'grade_around_house',
  'seat_house',
  'set_terrain_plane',
  'grade_along_line',
  'add_terraces',
] as const

const V2_SITE_FIELDS = ['terrainZones', 'terrainGenOverlay', 'terrainRoads', 'slots'] as const

const requiresV2 = (what: string, details: Record<string, unknown>) =>
  new AgentRefusal(
    'requires_terrain_v2',
    `Requires Terrain v2: ${what}. This site is on Terrain v1, a single sculpted heightfield; nothing was changed. Terrain reads, its lot, water and planting work as they are.`,
    details,
  )

/** What a written record holds that only version 2 draws, in words; null when it holds nothing so. */
function v2Content(
  type: unknown,
  data: Readonly<Record<string, unknown>>,
  isSiteRecord: boolean,
): string | null {
  if (TERRAIN_V2_KINDS.has(String(type))) return `a ${type} is part of it`
  if (type === 'slab' && data.terrainMode === 'draped')
    return 'a slab draped over the ground is part of it'
  if (!isSiteRecord) return null
  if (data.terrainVersion === 2) return 'a site moves to it from the editor, not by an edit'
  const field = V2_SITE_FIELDS.find((name) => data[name] != null)
  return field ? `a site's ${field} are part of it` : null
}

/** A scene with no site has no ground to version: each tool says so itself. */
const onTerrainV1 = (nodes: SceneNodes, existingSites: ReadonlyMap<string, SiteNode>) =>
  existingSites.size > 0 && resolveSiteTerrainVersion(nodes) === 1

type NodePatchMap = ReadonlyMap<string, Record<string, unknown> | null>

function readPostNode(
  nodes: SceneNodes,
  edits: NodePatchMap,
  id: string,
): Record<string, unknown> | null {
  if (edits.has(id)) return edits.get(id) ?? null
  const base = nodes[id]
  return base ? (base as unknown as Record<string, unknown>) : null
}

/** Walks parent links from `startId` (inclusive) in the post-transaction graph to find the owning `site`. */
function ancestorSiteOf(
  nodes: SceneNodes,
  edits: NodePatchMap,
  existingSites: ReadonlyMap<string, SiteNode>,
  createdSites: ReadonlySet<string>,
  startId: string | null | undefined,
): SiteNode | null {
  let cursor = startId ?? null
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    const node = readPostNode(nodes, edits, cursor)
    if (!node) return null
    if (existingSites.has(cursor) || createdSites.has(cursor)) return node as unknown as SiteNode
    cursor = typeof node.parentId === 'string' ? node.parentId : null
  }
  return null
}

/**
 * Whether `site` is restricted to Terrain v1 — either it was created/recreated in this transaction,
 * it was already v1 before the transaction, or the transaction leaves it on v1: no `terrainVersion`
 * and no tile or break, whichever of them goes first.
 */
function isV1Site(
  nodes: SceneNodes,
  edits: NodePatchMap,
  existingSites: ReadonlyMap<string, SiteNode>,
  createdSites: ReadonlySet<string>,
  site: SiteNode | null,
): boolean {
  if (!site) return onTerrainV1(nodes, existingSites)
  if (createdSites.has(site.id) || site.terrainVersion === 1) return true
  const original = existingSites.get(site.id)
  if (!original) return true
  return terrainVersionOf(original, nodes) === 1 || terrainVersionAfter(site, nodes, edits) === 1
}

/**
 * {@link isV1Site} between two writes of an ordered transaction. A site whose last tile has gone may
 * be given another by a later write, so it is on v1 here only where a write says so itself.
 */
function isV1SiteMeanwhile(
  nodes: SceneNodes,
  edits: NodePatchMap,
  existingSites: ReadonlyMap<string, SiteNode>,
  createdSites: ReadonlySet<string>,
  site: SiteNode | null,
): boolean {
  const original = site && !createdSites.has(site.id) ? existingSites.get(site.id) : undefined
  if (!site || !original || site.terrainVersion !== original.terrainVersion)
    return isV1Site(nodes, edits, existingSites, createdSites, site)
  return terrainVersionOf(original, nodes) === 1
}

/** Collects `rootId` and all of its post-transaction descendants without enumerating the full scene. */
function subtreeIds(nodes: SceneNodes, edits: NodePatchMap, rootId: string): string[] {
  const editedByParent = new Map<string, string[]>()
  for (const [id, node] of edits.entries()) {
    if (!node || typeof node.parentId !== 'string') continue
    const list = editedByParent.get(node.parentId)
    if (list) list.push(id)
    else editedByParent.set(node.parentId, [id])
  }
  const result: string[] = []
  const queue = [rootId]
  const seen = new Set<string>()
  while (queue.length > 0) {
    const current = queue.shift()!
    const node = readPostNode(nodes, edits, current)
    if (seen.has(current) || !node) continue
    seen.add(current)
    result.push(current)
    for (const child of editedByParent.get(current) ?? []) queue.push(child)
    for (const child of queryNodes(nodes, { parentId: current })) {
      const post = readPostNode(nodes, edits, child.id)
      if (post && post.parentId === current) queue.push(child.id)
    }
    const listed = node.children
    if (Array.isArray(listed)) {
      for (const child of listed) {
        if (typeof child !== 'string') continue
        const post = readPostNode(nodes, edits, child)
        if (post && (post.parentId === current || post.parentId === undefined)) queue.push(child)
      }
    }
  }
  return result
}

/**
 * The refusal of an ordered write transaction (or terrain authoring tool call) that would bring
 * Terrain v2 content into a Terrain v1 site; null when valid. The transaction is judged by what it
 * leaves; with `eachWrite`, by what every write of it leaves, so that nothing passes through a site
 * that cannot hold it on its way to another.
 */
export function terrainWriteRefusal(
  nodes: SceneNodes,
  writes: readonly NodeWrite[],
  authoringCall?: { tool: string; targetSiteId?: unknown },
  { eachWrite = false }: { eachWrite?: boolean } = {},
): AgentRefusal | null {
  const existingSites = new Map<string, SiteNode>(
    queryNodes<SiteNode>(nodes, { type: 'site' }).map((site) => [site.id, site]),
  )
  if (authoringCall) {
    const explicitSite =
      typeof authoringCall.targetSiteId === 'string'
        ? (existingSites.get(authoringCall.targetSiteId) ?? null)
        : null
    if (
      explicitSite ? terrainVersionOf(explicitSite, nodes) === 1 : onTerrainV1(nodes, existingSites)
    )
      return requiresV2(`${authoringCall.tool} shapes ground with tiles, breaks and ramps`, {
        tool: authoringCall.tool,
      })
  }
  const edits = new Map<string, Record<string, unknown> | null>()
  const createdSites = new Set<string>()
  const touched = new Map<string, { index: number; reparented: boolean }>()
  /** The refusal of what a write at `index` left at `id`, and under it where it was put there. */
  const refusalAt = (id: string, index: number, withSubtree: boolean, onV1: typeof isV1Site) => {
    if (!readPostNode(nodes, edits, id)) return null
    for (const checkId of withSubtree ? subtreeIds(nodes, edits, id) : [id]) {
      const candidate = readPostNode(nodes, edits, checkId)
      if (!candidate) continue
      const isSiteRecord = existingSites.has(checkId) || createdSites.has(checkId)
      const what = v2Content(candidate.type, candidate, isSiteRecord)
      if (!what) continue
      const owningSite = ancestorSiteOf(nodes, edits, existingSites, createdSites, checkId)
      if (onV1(nodes, edits, existingSites, createdSites, owningSite))
        return requiresV2(what, { id: checkId, index })
    }
    return null
  }

  for (const [index, write] of writes.entries()) {
    if (write.op === 'delete') {
      edits.set(write.id, null)
      touched.delete(write.id)
      continue
    }
    if (write.op === 'create') {
      const raw = write.node as Record<string, unknown> & { id?: string; parentId?: string | null }
      const nodeId = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `__create_${index}`
      const effectiveParentId =
        'parentId' in write && (write as { parentId?: string | null }).parentId
          ? (write as { parentId?: string | null }).parentId
          : raw.parentId
      const createdNode: Record<string, unknown> =
        effectiveParentId !== undefined
          ? { ...raw, id: nodeId, parentId: effectiveParentId }
          : { ...raw, id: nodeId }
      edits.set(nodeId, createdNode)
      // Always inspect descendants on create so delete+recreate of a container/site cannot carry v2 children into v1.
      touched.set(nodeId, { index, reparented: true })
      if (createdNode.type === 'site') {
        createdSites.add(nodeId)
        const what = v2Content(createdNode.type, createdNode, true)
        if (what) return requiresV2(what, { id: nodeId, index })
      }
      if (eachWrite) {
        // Only a node put back where one stood can have any under it already.
        const passing = refusalAt(nodeId, index, nodes[nodeId] !== undefined, isV1SiteMeanwhile)
        if (passing) return passing
      }
      continue
    }
    const existing = readPostNode(nodes, edits, write.id)
    const prevParent = typeof existing?.parentId === 'string' ? existing.parentId : null
    const updated: Record<string, unknown> = existing
      ? { ...existing, ...(write.data as Record<string, unknown>) }
      : { id: write.id, ...(write.data as Record<string, unknown>) }
    edits.set(write.id, updated)
    const nextParent = typeof updated.parentId === 'string' ? updated.parentId : null
    const isSiteId = existingSites.has(write.id) || createdSites.has(write.id)
    const downgradedSite = isSiteId && updated.terrainVersion !== existing?.terrainVersion
    const reparented = prevParent !== nextParent || downgradedSite || 'children' in write.data
    touched.set(write.id, {
      index,
      reparented: Boolean(touched.get(write.id)?.reparented) || reparented,
    })
    if (eachWrite) {
      const passing = refusalAt(write.id, index, reparented, isV1SiteMeanwhile)
      if (passing) return passing
    }
  }

  // Losing its last tile or break can take a site back to v1 with no write to the site itself.
  for (const [id, site] of existingSites) {
    const after = createdSites.has(id) ? null : readPostNode(nodes, edits, id)
    if (!after || terrainVersionOf(site, nodes) === 1) continue
    if (terrainVersionAfter(after as unknown as SiteNode, nodes, edits) === 2) continue
    let index = 0
    for (const [at, write] of writes.entries())
      if (write.op !== 'create' && (write.id === id || nodes[write.id]?.parentId === id)) index = at
    touched.set(id, { index, reparented: true })
  }

  for (const [id, { index, reparented }] of touched.entries()) {
    const refusal = refusalAt(id, index, reparented, isV1Site)
    if (refusal) return refusal
  }
  return null
}

/** Throws {@link terrainWriteRefusal} of an operation's changes. */
export function refuseTerrainVersionChanges(nodes: SceneNodes, changes: SceneChanges | undefined) {
  const refusal = changes && terrainWriteRefusal(nodes, writesOf(changes))
  if (refusal) throw refusal
}

/**
 * Operations by tool name, each refused where it needs, or would write, Terrain v2 on a version 1
 * site. The ones named in `asTheyAre` are left as they are.
 */
export const keepingTerrainVersion = <Operations extends Record<string, AgentOperation<never>>>(
  operations: Operations,
  asTheyAre: readonly (keyof Operations)[],
): Operations => {
  const authoring: readonly string[] = TERRAIN_V2_TOOLS
  return Object.fromEntries(
    Object.entries(operations).map(([name, operation]) => [
      name,
      asTheyAre.includes(name)
        ? operation
        : (((nodes, input, context) => {
            if (authoring.includes(name)) {
              const targetSiteId =
                input && typeof input === 'object' && 'siteId' in input
                  ? (input as { siteId?: unknown }).siteId
                  : undefined
              const preRefusal = terrainWriteRefusal(nodes, [], { tool: name, targetSiteId })
              if (preRefusal) throw preRefusal
            }
            const outcome = operation(nodes, input, context)
            refuseTerrainVersionChanges(nodes, outcome.changes)
            return outcome
          }) satisfies AgentOperation<never>),
    ]),
  ) as Operations
}
