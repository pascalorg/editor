import { defaultI18n, SITE_GROUND_DEPENDENCY_TYPES, type TreeNode } from '@pascal-app/core'
import { addTree } from '@pascal-app/core/agent-operations'
import type { NodeEditContribution } from '../definition-contributions'
import { siteFloorplanDependencies } from '../shared/site-ground-invalidation'
import { isTreePositionAllowed } from './movement'
import { treeParametrics } from './parametrics'
import { treeSeedOf } from './placement'

export const treeEditContribution: NodeEditContribution<typeof TreeNode> = {
  snapProfile: 'item',
  placement: {
    goesOn: [{ facing: 'up', takes: 'load', carries: false }],
    pose: 'vertical',
    // Every planted tree grows its own shape. The seed follows the draft's id, so the
    // ghost is the tree a click plants, and the next draft is a different one.
    seed: (node) => ({ seed: treeSeedOf(node.id) }),
    plan: (node, nodes) => {
      if (!isTreePositionAllowed(node, node.position, nodes))
        return {
          node,
          refused: {
            reason: defaultI18n._(
              /* i18n */ {
                id: 'node.tree.placement.insideBuilding',
                message: 'Plant the trunk outside the building footprint.',
              },
            ),
          },
        }
      if (nodes[node.id]) return { node }
      const result = addTree(
        nodes,
        {
          siteId: node.parentId!,
          seed: node.seed,
          trees: [
            {
              at: [node.position[0], node.position[2]],
              form: node.form,
              heightM: node.heightM,
              spreadM: node.spreadM,
              foliage: node.foliage,
              density: node.density,
            },
          ],
        },
        { activeLevelId: null },
      )
      return { node: { ...result.changes?.create?.[0]?.node, ...node } }
    },
  },
  floorplanDependencies: (node, nodes) =>
    siteFloorplanDependencies(node, nodes, SITE_GROUND_DEPENDENCY_TYPES),
  parametrics: treeParametrics,
}
