import { type AnyNode, nodeRegistry, queryNodes, resolveSiteGround } from '@pascal-app/core'
import {
  installedContribution,
  installedContributionOfKind,
  type WalkObstacle,
} from '../../../lib/viewer-contribution'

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
  const type: AnyNode['type'][] = []
  for (const [kind] of nodeRegistry.entries())
    if (installedContributionOfKind(kind)?.walkObstacles) type.push(kind as AnyNode['type'])
  if (type.length === 0) return
  const context = { nodes, ground: resolveSiteGround(siteId, nodes) }
  for (const node of queryNodes(nodes, { type, parentId: siteId as AnyNode['id'] }))
    for (const obstacle of installedContribution(node)?.walkObstacles?.(node, context) ?? [])
      yield { ...obstacle, node }
}
