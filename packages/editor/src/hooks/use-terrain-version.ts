import { resolveSiteTerrainVersion, type TerrainVersion, useScene } from '@pascal-app/core'

/** The active root site's terrain model: what decides which ground tools the editor offers. */
export function useTerrainVersion(): TerrainVersion {
  return useScene((state) =>
    resolveSiteTerrainVersion(useScene.document.retainedView().nodes, state.rootNodeIds),
  )
}
