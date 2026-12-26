import type { NodeEditContribution } from '../definition-contributions'
import { robotToPlace } from './host'
import { robotParametrics } from './parametrics'
import type { RobotNode } from './schema'

export const robotEditContribution: NodeEditContribution<typeof RobotNode> = {
  preview: () => import('./renderer').then(({ RobotPreview }) => ({ default: RobotPreview })),
  snapProfile: 'item',
  parametrics: robotParametrics,
  placement: {
    goesOn: [{ facing: 'up', takes: 'load', carries: false }],
    pose: 'vertical',
    parent: 'level',
    snapTo: ['axis'],
    seed: (node) => {
      const { height = 0, ...fields } = robotToPlace() ?? {}
      return { ...fields, position: [node.position[0], height, node.position[2]] }
    },
    // It keeps its height over the ground it goes to; one that is bound has it as its offset.
    fit: (node, { from }) => {
      const [x, y, z] = node.position
      const raise = from.position[1]
      const on = node.surfaceBinding
      // Carried over the ground, it is as high as it was.
      if (from.surfaceBinding || (!on && Math.abs(y - raise) < 1e-6)) return { node }
      return {
        node: {
          ...node,
          position: [x, y + raise, z],
          ...(on && { surfaceBinding: { ...on, offset: raise } }),
        },
      }
    },
  },
}
