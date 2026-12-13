import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type AnyNode, BuildingNode, LevelNode, StructuralGridNode } from '@pascal-app/core'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'
import { expectWellFormedStep } from './export-step-check'

function fixture() {
  const nodes: Record<string, AnyNode> = {}
  for (const suffix of ['a', 'b']) {
    const building = BuildingNode.parse({
      id: `building_${suffix}`,
      position: [20, 1, 30],
      rotation: [0, 0.4, 0],
    })
    const level = LevelNode.parse({ id: `level_${suffix}`, parentId: building.id })
    const axes = [
      StructuralGridNode.parse({
        id: `structural-grid_${suffix}1`,
        parentId: building.id,
        start: [2, 0],
        end: [2, 8],
        label: '1',
        showOnLevels: [level.id],
      }),
      StructuralGridNode.parse({
        id: `structural-grid_${suffix}b`,
        parentId: building.id,
        start: [0, 3],
        end: [8, 3],
        label: 'B',
        showOnLevels: [],
      }),
      StructuralGridNode.parse({
        id: `structural-grid_${suffix}duplicate`,
        parentId: building.id,
        start: [0, 3],
        end: [8, 3],
        label: 'B',
      }),
    ]
    building.children = [level.id, ...axes.map((axis) => axis.id)]
    for (const node of [building, level, ...axes]) nodes[node.id] = node
  }
  return nodes
}

test('IFC exports one building-contained grid per building with labelled curves, regardless of plan display', async () => {
  const nodes = fixture()
  const { ifc, summary } = buildIfcExport({
    nodes,
    collections: {
      collection_grids: {
        id: 'collection_grids',
        name: 'Grids',
        nodeIds: Object.values(nodes)
          .filter((node) => node.type === 'structural-grid')
          .map((node) => node.id),
      },
    },
  })
  expect(summary.elements.IFCGRID).toBe(2)
  expect(summary.skipped).toEqual([])
  expectWellFormedStep(ifc)
  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(ifc))
  try {
    const assignments = api.GetLineIDsWithType(model, WebIFC.IFCRELASSIGNSTOGROUP)
    expect(assignments.size()).toBe(1)
    const members = api
      .GetLine(model, assignments.get(0))
      .RelatedObjects.map((ref: any) => ref.value)
    expect(members).toHaveLength(2)
    expect(new Set(members).size).toBe(members.length)
    const grids = api.GetLineIDsWithType(model, WebIFC.IFCGRID)
    expect(grids.size()).toBe(2)
    const relations = api.GetLineIDsWithType(model, WebIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE)
    for (let index = 0; index < grids.size(); index++) {
      const id = grids.get(index)
      const grid = api.GetLine(model, id, true)
      expect(grid.UAxes.map((axis: any) => axis.AxisTag.value)).toEqual(['1'])
      expect(grid.VAxes.map((axis: any) => axis.AxisTag.value)).toEqual(['B', 'B'])
      expect(
        grid.UAxes[0].AxisCurve.Points.map((point: any) =>
          point.Coordinates.map((n: any) => n.value),
        ),
      ).toEqual([
        [2, 0],
        [2, -8],
      ])
      expect(
        grid.VAxes[0].AxisCurve.Points.map((point: any) =>
          point.Coordinates.map((n: any) => n.value),
        ),
      ).toEqual([
        [0, -3],
        [8, -3],
      ])
      expect(grid.UAxes[0].SameSense.value).toBe(true)
      const containment = Array.from({ length: relations.size() }, (_, i) =>
        api.GetLine(model, relations.get(i)),
      ).find((rel) => rel.RelatedElements.some((ref: any) => ref.value === id))
      expect(containment).toBeDefined()
      const building = api.GetLine(model, containment.RelatingStructure.value)
      expect(building.type).toBe(WebIFC.IFCBUILDING)
      const local = api.GetLine(model, api.GetLine(model, id).ObjectPlacement.value)
      expect(local.PlacementRelTo.value).toBe(building.ObjectPlacement.value)
      expect(grid.Representation.Representations[0].Items[0].Elements).toHaveLength(3)
    }
  } finally {
    api.CloseModel(model)
    api.Dispose()
  }
})

test('IFC grid honors export exclusions and reports incomplete or degenerate axes', () => {
  const nodes = fixture()
  expect(
    buildIfcExport({ nodes, excludedNodeTypes: ['structural-grid'] }).summary.elements.IFCGRID,
  ).toBeUndefined()
  nodes.building_b!.visible = false
  expect(buildIfcExport({ nodes, onlyVisible: true }).summary.elements.IFCGRID).toBe(1)
  const axis = nodes['structural-grid_a1'] as StructuralGridNode
  axis.end = axis.start
  const output = buildIfcExport({ nodes, onlyVisible: true })
  expect(output.summary.elements.IFCGRID).toBeUndefined()
  expect(output.summary.skipped).toEqual(
    expect.arrayContaining([
      { nodeId: axis.id, type: axis.type, reason: 'degenerate' },
      { nodeId: 'structural-grid_ab', type: axis.type, reason: 'incomplete-grid' },
    ]),
  )
  expectWellFormedStep(output.ifc)
})

test('IFC grid writes a third axis direction as its own W row', () => {
  const nodes = fixture()
  const diagonal = StructuralGridNode.parse({
    id: 'structural-grid_adiagonal',
    parentId: 'building_a',
    start: [0, 0],
    end: [6, 6],
    label: 'D',
  })
  nodes[diagonal.id] = diagonal
  const building = nodes.building_a as BuildingNode
  building.children = [...(building.children ?? []), diagonal.id]
  const { ifc, summary } = buildIfcExport({ nodes })
  expect(summary.skipped).toEqual([])
  expectWellFormedStep(ifc)
  const grids = ifc.split('\n').filter((line) => line.includes('IFCGRID('))
  const threeRows = /\(#[\d,#]+\),\(#[\d,#]+\),\(#[\d,#]+\)/
  expect(grids.filter((line) => threeRows.test(line))).toHaveLength(1)
  expect(grids).toHaveLength(2)
})
