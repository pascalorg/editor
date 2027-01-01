import {
  type AnyNodeId,
  resolveSiteTerrainVersion,
  type SiteNode,
  type TerrainVersion,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { drawingParentId } from '../lib/drawing-parent'

type Selection = { levelId?: string | null; buildingId?: string | null }

/**
 * The terrain model of the site a ground tool would draw in: what decides which of them the
 * editor offers. Nothing selected means the first root site, as it does for the tools.
 */
export function activeTerrainVersion(
  selection: Selection = useViewer.getState().selection,
): TerrainVersion {
  const { nodes } = useScene.document.retainedView()
  const siteId = drawingParentId({ floorplanScope: 'site' }, selection)
  const site = siteId && (nodes[siteId as AnyNodeId] as SiteNode | undefined)
  return site
    ? resolveSiteTerrainVersion(site, nodes)
    : resolveSiteTerrainVersion(nodes, useScene.getState().rootNodeIds)
}

export function useTerrainVersion(): TerrainVersion {
  const levelId = useViewer((state) => state.selection.levelId)
  const buildingId = useViewer((state) => state.selection.buildingId)
  return useScene(() => activeTerrainVersion({ levelId, buildingId }))
}
