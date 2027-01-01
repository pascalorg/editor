import { queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode } from '../schema'
import type { SiteNode } from '../schema/nodes/site'

/** 1: the lot's own heightfield. 2: that field with terrain tiles, breaks and graded ramps over it. */
export type TerrainVersion = 1 | 2

type Nodes = Readonly<Record<string, AnyNode>>
type VersionedSite = Partial<Pick<SiteNode, 'id' | 'terrainVersion'>>

/** The kinds only the second model holds: a site on the first one neither offers nor accepts them. */
export const TERRAIN_V2_KINDS: ReadonlySet<string> = new Set([
  'terrain-tile',
  'terrain-break',
  'ramp',
])

const TILED_TYPES = ['terrain-tile', 'terrain-break'] as const

const isSite = (source: VersionedSite | Nodes): source is SiteNode =>
  (source as { type?: unknown }).type === 'site'

/**
 * Which terrain model a site, or a whole scene, is on. A site stored without a version but with
 * tiles or breaks under it can only have been drawn by the second one. Everything that reads,
 * draws or edits the ground asks here, so no two of them can disagree about a scene.
 */
export function resolveSiteTerrainVersion(
  source: SiteNode | Nodes,
  nodesOrRoots?: Nodes | readonly string[],
): TerrainVersion {
  if (isSite(source))
    return terrainVersionOf(
      source,
      Array.isArray(nodesOrRoots) ? undefined : (nodesOrRoots as Nodes | undefined),
    )
  const sites = queryNodes<SiteNode>(source, { type: 'site' })
  if (Array.isArray(nodesOrRoots)) {
    const byId = new Map(sites.map((site) => [site.id, site]))
    for (const id of nodesOrRoots) {
      const rootSite = byId.get(id)
      if (rootSite) return terrainVersionOf(rootSite, source)
    }
  }
  const tiled =
    queryNodes(source, { type: TILED_TYPES }).length > 0 ||
    sites.some((site) => site.type === 'site' && site.terrainVersion === 2)
  return tiled ? 2 : 1
}

/** {@link resolveSiteTerrainVersion} for a reader that holds only part of a site. */
export function terrainVersionOf(
  site: VersionedSite | null | undefined,
  nodes?: Nodes,
): TerrainVersion {
  if (!site) return 1
  if (site.terrainVersion === 2) return 2
  if (!site.id || !nodes) return 1
  return tiledSitesOf(nodes).has(site.id) ? 2 : 1
}

/**
 * {@link terrainVersionOf} once `edits` are in: each record as it would stand, null where it goes.
 */
export function terrainVersionAfter(
  site: VersionedSite,
  nodes: Nodes,
  edits: ReadonlyMap<string, Readonly<Record<string, unknown>> | null>,
): TerrainVersion {
  if (site.terrainVersion === 2) return 2
  const tiled: readonly unknown[] = TILED_TYPES
  for (const record of edits.values())
    if (record?.parentId === site.id && tiled.includes(record?.type)) return 2
  for (const node of queryNodes(nodes, { type: TILED_TYPES }))
    if (node.parentId === site.id && !edits.has(node.id)) return 2
  return 1
}

const tiledSites = new WeakMap<Nodes, { version: number; ids: ReadonlySet<string | null> }>()

/** The sites with tiles or breaks under them, found once for each state of a tracked record. */
function tiledSitesOf(nodes: Nodes): ReadonlySet<string | null> {
  const version = nodeRecordVersion(nodes)
  const known = version === undefined ? undefined : tiledSites.get(nodes)
  if (known && known.version === version) return known.ids
  const ids = new Set(queryNodes(nodes, { type: TILED_TYPES }).map((node) => node.parentId))
  if (version !== undefined) tiledSites.set(nodes, { version, ids })
  return ids
}
