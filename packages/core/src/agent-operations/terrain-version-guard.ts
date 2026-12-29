import { AgentRefusal } from '../agent-tools/refusal'
import {
  resolveSiteTerrainVersion,
  TERRAIN_V2_KINDS,
  terrainVersionOf,
} from '../lib/terrain-version'
import { queryNodes } from '../runtime/node-queries'
import type { SiteNode } from '../schema/nodes/site'
import { writesOf } from './apply-changes'
import type { AgentOperation, NodeWrite, SceneNodes } from './types'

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
function v2Content(type: unknown, data: Readonly<Record<string, unknown>>): string | null {
  if (TERRAIN_V2_KINDS.has(String(type))) return `a ${type} is part of it`
  if (type === 'slab' && data.terrainMode === 'draped')
    return 'a slab draped over the ground is part of it'
  if (type !== 'site') return null
  if (data.terrainVersion === 2) return 'a site moves to it from the editor, not by an edit'
  const field = V2_SITE_FIELDS.find((name) => data[name] != null)
  return field ? `a site's ${field} are part of it` : null
}

/** A scene with no site has no ground to version: each tool says so itself. */
const onTerrainV1 = (nodes: SceneNodes) =>
  queryNodes(nodes, { type: 'site' }).length > 0 && resolveSiteTerrainVersion(nodes) === 1

/** Walks parent links from `startId` (inclusive) to find the owning `site` node, if any. */
function ancestorSiteOf(
  nodes: SceneNodes,
  created: ReadonlyMap<string, Record<string, unknown>>,
  startId: string | null | undefined,
): SiteNode | null {
  let cursor = startId ?? null
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    const node = (nodes[cursor] ?? created.get(cursor)) as
      | { type?: string; parentId?: string | null }
      | undefined
    if (!node) return null
    if (node.type === 'site') return node as SiteNode
    cursor = node.parentId ?? null
  }
  return null
}

/** Whether a write targets a Terrain v1 site (even in a multi-site scene that also has a v2 site). */
function writeTargetsV1Site(
  nodes: SceneNodes,
  created: ReadonlyMap<string, Record<string, unknown>>,
  write: Exclude<NodeWrite, { op: 'delete' }>,
): boolean {
  if (write.op === 'create') {
    if (write.node.type === 'site') return true
    const parentSite = ancestorSiteOf(nodes, created, write.node.parentId)
    if (parentSite) return terrainVersionOf(parentSite, nodes) === 1
    return onTerrainV1(nodes)
  }
  const existing = nodes[write.id]
  const currentSite = ancestorSiteOf(nodes, created, write.id)
  if (currentSite && terrainVersionOf(currentSite, nodes) === 1) return true
  const nextParentId =
    typeof write.data.parentId === 'string' || write.data.parentId === null
      ? write.data.parentId
      : undefined
  if (nextParentId !== undefined) {
    const destSite = ancestorSiteOf(nodes, created, nextParentId)
    if (destSite && terrainVersionOf(destSite, nodes) === 1) return true
  }
  if (currentSite || existing) return false
  return onTerrainV1(nodes)
}

/** The refusal of a write that would bring Terrain v2 into a version 1 site; null when none does. */
export function terrainWriteRefusal(
  nodes: SceneNodes,
  writes: readonly NodeWrite[],
): AgentRefusal | null {
  const created = new Map<string, Record<string, unknown>>()
  for (const write of writes) {
    if (write.op === 'create') created.set(write.node.id, write.node as Record<string, unknown>)
  }
  for (const write of writes) {
    if (write.op === 'delete') continue
    const id = write.op === 'create' ? write.node.id : write.id
    const existing =
      write.op === 'update' ? (nodes[id] as Record<string, unknown> | undefined) : undefined
    const effectiveType =
      write.op === 'create' ? write.node.type : (write.data.type ?? existing?.type)
    const effectiveData =
      write.op === 'create'
        ? (write.node as Record<string, unknown>)
        : {
            ...(existing && write.data.parentId !== undefined ? existing : {}),
            ...(write.data as Record<string, unknown>),
          }
    const what = v2Content(effectiveType, effectiveData)
    if (what && writeTargetsV1Site(nodes, created, write)) return requiresV2(what, { id })
  }
  return null
}

/** Operations by tool name, each refused where it needs, or would write, Terrain v2 on a version 1 site. */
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
              const explicitSite =
                typeof targetSiteId === 'string' && nodes[targetSiteId]?.type === 'site'
                  ? (nodes[targetSiteId] as SiteNode)
                  : null
              if (explicitSite ? terrainVersionOf(explicitSite, nodes) === 1 : onTerrainV1(nodes))
                throw requiresV2(`${name} shapes ground with tiles, breaks and ramps`, {
                  tool: name,
                })
            }
            const outcome = operation(nodes, input, context)
            const refusal = outcome.changes && terrainWriteRefusal(nodes, writesOf(outcome.changes))
            if (refusal) throw refusal
            return outcome
          }) satisfies AgentOperation<never>),
    ]),
  ) as Operations
}
