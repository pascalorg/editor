import { queryNodes } from '../runtime/node-queries'
import type { AnyNode } from '../schema'
import type { SiteNode } from '../schema/nodes/site'

/** 1: the lot's own heightfield. 2: that field with terrain tiles, breaks and graded ramps over it. */
export type TerrainVersion = 1 | 2

type Nodes = Readonly<Record<string, AnyNode>>
type VersionedSite = Partial<Pick<SiteNode, 'id' | 'terrainVersion'>>

const TILED_TYPES = ['terrain-tile', 'terrain-break'] as const

const isSite = (source: VersionedSite | Nodes): source is SiteNode =>
  (source as { type?: unknown }).type === 'site'

/**
 * Which terrain model a site, or a whole scene, is on. A site stored without a version but with
 * tiles or breaks under it can only have been drawn by the second one. Everything that reads,
 * draws or edits the ground asks here, so no two of them can disagree about a scene.
 */
export function resolveSiteTerrainVersion(source: SiteNode | Nodes, nodes?: Nodes): TerrainVersion {
  if (isSite(source)) return terrainVersionOf(source, nodes)
  const tiled =
    queryNodes(source, { type: TILED_TYPES }).length > 0 ||
    queryNodes(source, { type: 'site' }).some(
      (site) => site.type === 'site' && site.terrainVersion === 2,
    )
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
  return queryNodes(nodes, { type: TILED_TYPES, parentId: site.id }).length > 0 ? 2 : 1
}
