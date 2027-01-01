import { type AnyNode, resolveSiteGround } from '@pascal-app/core'
import type { WalkObstacle, WalkObstacleContext } from '../../../lib/viewer-contribution'
import { contributingNodes } from './contributing-nodes'

/**
 * What stands on the Site and stops a walker, as its kind tells it: tree trunks, hedges, beds.
 *
 * Their nodes are category `site` and their drawn meshes are leaves, drawn in shared batches for
 * trees, so the generic sweep neither sees them nor should copy them. The solids here are read
 * from the nodes and the shared ground, a few faces each, whatever the renderer has mounted.
 * Everything is in the Site's frame; the caller applies the Site's matrix.
 */
export type SiteObstacle = WalkObstacle & { node: AnyNode }

/** Every obstacle standing on `siteId`. Shapes are only built once a walk cell reaches them. */
export function* siteObstacles(
  siteId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): Generator<SiteObstacle> {
  let context: WalkObstacleContext | undefined
  for (const [node, obstaclesOf] of contributingNodes(nodes, 'walkObstacles', siteId)) {
    context ??= { nodes, ground: resolveSiteGround(siteId, nodes) }
    for (const obstacle of obstaclesOf(node, context)) yield { ...obstacle, node }
  }
}
