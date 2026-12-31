import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BeamNode,
  BuildingNode,
  ColumnNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  ShelfNode,
} from '@pascal-app/core'
import { buildLevelDuplicateCreateOps } from '@pascal-app/core/building'
import { builtinPlugin } from '../index'

test('a structure-only copy of a level keeps its columns and beams, not its furniture', () => {
  const restore = nodeRegistry._snapshot()
  try {
    for (const definition of builtinPlugin.nodes ?? [])
      if (!nodeRegistry.get(definition.kind)) registerNode(definition)
    const parts = [
      ColumnNode.parse({ parentId: 'level_source' }),
      BeamNode.parse({ parentId: 'level_source', start: [0, 0], end: [3, 0] }),
      ShelfNode.parse({ parentId: 'level_source' }),
    ] as AnyNode[]
    const level = LevelNode.parse({
      id: 'level_source',
      parentId: 'building_source',
      children: parts.map((part) => part.id),
    })
    const building = BuildingNode.parse({ id: 'building_source', children: [level.id] })
    const nodes = Object.fromEntries(
      [building, level, ...parts].map((node) => [node.id, node]),
    ) as Record<AnyNodeId, AnyNode>
    for (const preset of ['structure', 'structure-materials'] as const) {
      const plan = buildLevelDuplicateCreateOps({ nodes, level, levels: [level], preset })
      if ('kind' in plan) throw new Error(plan.kind)
      expect(plan.createOps.map((op) => op.node.type).sort()).toEqual(['beam', 'column', 'level'])
    }
  } finally {
    restore()
  }
})
