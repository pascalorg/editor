import { resolveSiteTerrainVersion, type TerrainVersion, useScene } from '@pascal-app/core'

/** The active root site's terrain model: what decides which ground tools the editor offers. */
export function useTerrainVersion(): TerrainVersion {
  return useScene((state) => {
    const nodes = useScene.document.retainedView().nodes
    const rootSite = state.rootNodeIds.map((id) => nodes[id]).find((node) => node?.type === 'site')
    return rootSite ? resolveSiteTerrainVersion(rootSite, nodes) : resolveSiteTerrainVersion(nodes)
  })
}
