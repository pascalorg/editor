import type { SiteNode } from '@pascal-app/core'

/** A Site this kind can be drawn on: these are ground that only Terrain v2 holds. */
export const siteFor = (kind: string | undefined): Pick<SiteNode, 'terrainVersion'> =>
  kind === 'ramp' || kind === 'terrain-break' ? { terrainVersion: 2 } : {}
