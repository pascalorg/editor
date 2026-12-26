import { PLANTING_SCENE_DEPENDENCY_TYPES, type PlantingNode } from '@pascal-app/core'
import { addPlanting } from '@pascal-app/core/agent-operations'
import { polygonPointHandles } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { siteFloorplanDependencies } from '../shared/site-ground-invalidation'
import { plantingParametrics } from './parametrics'

export const plantingEditContribution: NodeEditContribution<typeof PlantingNode> = {
  snapProfile: 'structural',
  floorplanDependencies: (node, nodes) =>
    siteFloorplanDependencies(node, nodes, PLANTING_SCENE_DEPENDENCY_TYPES),
  parametrics: plantingParametrics,
  placement: {
    family: 'draw-area',
    options: { holes: false, elevation: 'ground' },
    placedFields: (node) => ({
      outline: (node as unknown as { polygon: [number, number][] }).polygon,
      area: undefined,
    }),
    create: (node, nodes) => {
      const result = addPlanting(
        nodes,
        {
          outline: node.outline,
          siteId: node.parentId ?? undefined,
          seed: node.seed,
          plants: node.plants,
          pattern: node.pattern,
          ground: node.ground,
          edging: node.edging,
        },
        { activeLevelId: null },
      )
      // The outline it was drawn by is the tool's, not the bed's.
      const { polygon: _drawn, ...bed } = node as PlantingNode & { polygon?: unknown }
      return { node: { ...bed, ...result.changes!.create![0]!.node, id: node.id } as PlantingNode }
    },
  },
  handles: (node) => polygonPointHandles(node, 'outline', node.outline ?? [], 0),
}
