import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  type GeometryContext,
  LevelNode,
  nodeRegistry,
  StructuralGridNode,
} from '@pascal-app/core'
import { normalizeScene } from '@pascal-app/core/scene-migrations'
import { collectSheetGeometry } from '@pascal-app/editor'
import { structuralGridRenderDefinition } from './definition.render'
import { buildStructuralGridFloorplan } from './floorplan'

const annotationVisibility = {
  automaticDimensions: true,
  contextualDimensions: false,
  manualDimensions: true,
  measurements: true,
  openingMarks: true,
  structuralGrids: true,
  roomLabels: true,
  roomDetails: true,
  roofPlan: false,
  stairAnnotations: true,
}

const context = {
  resolve: () => undefined,
  children: [],
  siblings: [],
  parent: null,
} satisfies GeometryContext

describe('buildStructuralGridFloorplan', () => {
  test('draws a datum axis with labels at both ends', () => {
    const grid = StructuralGridNode.parse({
      id: 'structural-grid_axis-1',
      start: [2, 1],
      end: [2, 8],
      label: '3',
    })

    const geometry = buildStructuralGridFloorplan(grid, context)
    expect(geometry?.kind).toBe('group')
    if (geometry?.kind !== 'group') return

    expect(geometry.children[0]).toMatchObject({
      kind: 'line',
      x1: 2,
      y1: 1,
      x2: 2,
      y2: 8,
      strokeDasharray: '10 4 2 4',
    })
    expect(geometry.children.filter((child) => child.kind === 'group')).toHaveLength(2)
    expect(JSON.stringify(geometry)).toContain('"text":"3"')
  })

  test('respects independent endpoint-bubble visibility', () => {
    const grid = StructuralGridNode.parse({
      start: [0, 0],
      end: [5, 0],
      label: 'A',
      showStartBubble: false,
    })

    const geometry = buildStructuralGridFloorplan(grid, context)
    expect(geometry?.kind).toBe('group')
    if (geometry?.kind !== 'group') return
    expect(geometry.children.filter((child) => child.kind === 'group')).toHaveLength(1)
  })

  test('omits a degenerate axis', () => {
    const grid = StructuralGridNode.parse({ start: [1, 1], end: [1, 1] })
    expect(buildStructuralGridFloorplan(grid, context)).toBeNull()
  })
})

test('upgraded grids retain plan and sheet geometry; new building axes appear on every storey', () => {
  const building = BuildingNode.parse({
    id: 'building_plan',
    children: ['level_lower', 'level_upper'],
  })
  const lower = LevelNode.parse({
    id: 'level_lower',
    parentId: building.id,
    children: ['structural-grid_lower'],
  })
  const upper = LevelNode.parse({
    id: 'level_upper',
    parentId: building.id,
    level: 1,
    children: ['structural-grid_upper'],
  })
  const a = StructuralGridNode.parse({
    id: 'structural-grid_lower',
    parentId: lower.id,
    label: 'B',
    start: [1, 2],
    end: [8, 2],
  })
  const b = StructuralGridNode.parse({
    id: 'structural-grid_upper',
    parentId: upper.id,
    label: 'B',
    start: [1, 2],
    end: [8, 2],
  })
  const nodes = Object.fromEntries([building, lower, upper, a, b].map((node) => [node.id, node]))
  const upgraded = normalizeScene({ nodes, rootNodeIds: [building.id] }, { strict: true }).scene
    .nodes as Record<string, AnyNode>
  const restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._register(structuralGridRenderDefinition)
  try {
    for (const [level, axis] of [
      [lower, a],
      [upper, b],
    ] as const) {
      const expected = buildStructuralGridFloorplan(axis, { ...context, parent: level })
      expect(
        buildStructuralGridFloorplan(upgraded[axis.id] as StructuralGridNode, {
          ...context,
          parent: level,
        }),
      ).toEqual(expected)
      for (const drawing of ['floor-plan', 'foundation-plan'] as const) {
        const expectedSheet = collectSheetGeometry({
          nodes,
          levelId: level.id,
          drawingType: drawing,
          annotationVisibility,
        })
        const sheet = collectSheetGeometry({
          nodes: upgraded,
          levelId: level.id,
          drawingType: drawing,
          annotationVisibility,
        })
        expect(sheet.map(({ id }) => id)).toEqual([axis.id])
        expect(sheet).toEqual(expectedSheet)
      }
    }
    const fresh = StructuralGridNode.parse({
      id: 'structural-grid_new',
      parentId: building.id,
      start: [4, 0],
      end: [4, 8],
    })
    upgraded[fresh.id] = fresh
    for (const level of [lower, upper]) {
      const geometry = collectSheetGeometry({
        nodes: upgraded,
        levelId: level.id,
        drawingType: 'floor-plan',
        annotationVisibility,
      })
      expect(geometry.map(({ id }) => id)).toContain(fresh.id)
      expect(
        buildStructuralGridFloorplan({ ...fresh, showOnLevels: [] }, { ...context, parent: level }),
      ).toBeNull()
    }
  } finally {
    restoreRegistry()
  }
})
