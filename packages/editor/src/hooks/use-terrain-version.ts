import { resolveSiteTerrainVersion, type TerrainVersion, useScene } from '@pascal-app/core'

/** The scene's terrain model: what decides which ground tools the editor offers. */
export function useTerrainVersion(): TerrainVersion {
  return useScene(() => resolveSiteTerrainVersion(useScene.document.retainedView().nodes))
}
