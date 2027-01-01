import type { AnyNode, SiteNode } from '@pascal-app/core'

/** The property line: the ground of a site is cut off along it. */
export const siteLot = (node: AnyNode) => (node as SiteNode).polygon.points
