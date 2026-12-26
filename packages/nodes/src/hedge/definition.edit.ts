import { type HedgeNode, SITE_GROUND_DEPENDENCY_TYPES } from '@pascal-app/core'
import { addHedge } from '@pascal-app/core/agent-operations'
import { pathPointHandles } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { siteFloorplanDependencies } from '../shared/site-ground-invalidation'
import { hedgeParametrics } from './parametrics'

/**
 * Hedge: drawn point by point and moved whole in the 3D view or on the plan, and edited
 * by its numbers in the panel.
 */
export const hedgeEditContribution: NodeEditContribution<typeof HedgeNode> = {
  snapProfile: 'structural',
  floorplanDependencies: (node, nodes) =>
    siteFloorplanDependencies(node, nodes, SITE_GROUND_DEPENDENCY_TYPES),
  parametrics: hedgeParametrics,
  placement: {
    family: 'draw-along-path',
    options: { ends: 'free', vertical: false, closable: true, single: false },
    create: (node, nodes) => {
      const result = addHedge(
        nodes,
        {
          points: node.path,
          closed: node.closed,
          siteId: node.parentId ?? undefined,
          seed: node.seed,
          height: node.height,
          width: node.width,
          curve: node.curve,
          clip: node.clip,
          leafSize: node.leafSize,
          leafColor: node.leafColor,
        },
        { activeLevelId: null },
      )
      return { node: { ...node, ...result.changes!.create![0]!.node, id: node.id } as HedgeNode }
    },
  },
  handles: (node) =>
    pathPointHandles(node, 'path', {
      place: ({ height }, [x, z]) => [x, height / 2, z],
    }),
}
