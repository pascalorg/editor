import { addSpawn } from '@pascal-app/core/agent-operations'
import type { NodeEditContribution } from '../definition-contributions'
import { spawnParametrics } from './parametrics'
import type { SpawnNode } from './schema'

export const spawnEditContribution: NodeEditContribution<typeof SpawnNode> = {
  preview: () => import('./renderer').then(({ SpawnPreview }) => ({ default: SpawnPreview })),
  snapProfile: 'item',
  parametrics: spawnParametrics,
  placement: {
    goesOn: [{ facing: 'up', takes: 'load', carries: false }],
    pose: 'vertical',
    parent: 'level',
    snapTo: ['axis'],
    plan: (node, nodes) => {
      const outcome = addSpawn(nodes, node, { activeLevelId: node.parentId })
      return { node, removals: outcome.changes?.delete }
    },
  },
}
