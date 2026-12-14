import type { NodeEditContribution } from '../definition-contributions'
import { robotToPlace } from './host'
import { robotParametrics } from './parametrics'
import type { RobotNode } from './schema'

export const robotEditContribution: NodeEditContribution<typeof RobotNode> = {
  preview: () => import('./renderer').then(({ RobotPreview }) => ({ default: RobotPreview })),
  snapProfile: 'item',
  parametrics: robotParametrics,
  placement: {
    family: 'place-on-surface',
    options: { surfaces: ['floor'], pose: 'vertical', parent: 'level', snapTo: ['axis'] },
    offset: (node) => node.position[1],
    placedFields: (node, context) => {
      if (context) return {}
      const { height = 0, ...fields } = robotToPlace() ?? {}
      return { ...fields, position: [node.position[0], height, node.position[2]] }
    },
  },
}
