import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type AnyNode,
  BlockNode,
  CabinetModuleNode,
  CabinetNode,
  DuctFittingNode,
  DuctSegmentNode,
  DuctTerminalNode,
  HvacEquipmentNode,
  ImportedMeshNode,
  LevelNode,
  LinesetNode,
  LiquidLineNode,
  PipeFittingNode,
  PipeSegmentNode,
  PipeTrapNode,
  ShelfNode,
} from '@pascal-app/core'
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'

function fixture() {
  const level = LevelNode.parse({ id: 'level_plain', height: 3 })
  const run = CabinetNode.parse({ parentId: level.id, position: [3, 1, -4], rotation: Math.PI / 2 })
  const module = CabinetModuleNode.parse({ parentId: run.id, position: [1, 0, 0] })
  run.children = [module.id]
  const values: AnyNode[] = [level, run, module]
  const path = [
    [0, 2, 0],
    [3, 2, 0],
    [3, 3, 2],
  ]
  for (const schema of [
    PipeSegmentNode,
    PipeFittingNode,
    PipeTrapNode,
    DuctSegmentNode,
    DuctFittingNode,
    DuctTerminalNode,
    HvacEquipmentNode,
    LinesetNode,
    LiquidLineNode,
    ShelfNode,
    BlockNode,
  ])
    values.push(schema.parse({ parentId: level.id, path }))
  values.push(
    ImportedMeshNode.parse({
      parentId: level.id,
      position: [-5, 0, 0],
      primitives: [
        {
          positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
          indices: [0, 1, 2],
          color: '#abcdef',
          opacity: 0.45,
        },
      ],
    }),
  )
  return { nodes: Object.fromEntries(values.map((node) => [node.id, node])), level, run, module }
}

test('headless export carries every wave-one kind as valid IFC triangle geometry', async () => {
  const { nodes, level, module } = fixture()
  const { ifc, summary } = buildIfcExport({
    nodes,
    buildGeometry: createBuiltinGeometryBuilder(nodes),
  })
  expect(summary.skipped).toEqual([])
  expect(summary.elements.IFCPIPESEGMENT).toBe(3)
  expect(summary.elements.IFCPIPEFITTING).toBe(2)
  expect(summary.elements.IFCDUCTSEGMENT).toBe(1)
  expect(summary.elements.IFCDUCTFITTING).toBe(1)
  expect(summary.elements.IFCAIRTERMINAL).toBe(1)
  expect(summary.elements.IFCUNITARYEQUIPMENT).toBe(1)
  expect(summary.elements.IFCFURNISHINGELEMENT).toBe(3)
  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(ifc))
  try {
    const carried = new Set<string>()
    const min = [Infinity, Infinity, Infinity],
      max = [-Infinity, -Infinity, -Infinity]
    api.StreamAllMeshes(model, (mesh) => {
      expect(mesh.geometries.size()).toBeGreaterThan(0)
      const id = api.GetLine(model, mesh.expressID).Tag.value
      carried.add(id)
      if (nodes[id]?.type === 'imported-mesh') {
        const color = mesh.geometries.get(0).color
        expect(color.x).toBeCloseTo(0xab / 255, 3)
        expect(color.y).toBeCloseTo(0xcd / 255, 3)
        expect(color.z).toBeCloseTo(0xef / 255, 3)
        expect(color.w).toBeCloseTo(0.45, 5)
      }
      if (id !== module.id) return
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const placed = mesh.geometries.get(i),
          matrix = placed.flatTransformation
        const geometry = api.GetGeometry(model, placed.geometryExpressID)
        const vertices = api.GetVertexArray(geometry.GetVertexData(), geometry.GetVertexDataSize())
        for (let j = 0; j < vertices.length; j += 6) {
          const x = vertices[j]!,
            y = vertices[j + 1]!,
            z = vertices[j + 2]!
          for (let axis = 0; axis < 3; axis++) {
            const value =
              matrix[axis]! * x + matrix[axis + 4]! * y + matrix[axis + 8]! * z + matrix[axis + 12]!
            min[axis] = Math.min(min[axis]!, value)
            max[axis] = Math.max(max[axis]!, value)
          }
        }
        geometry.delete()
      }
    })
    expect([...carried].sort()).toEqual(
      Object.keys(nodes)
        .filter((id) => id !== level.id)
        .sort(),
    )
    const bounds = createBuiltinGeometryBuilder(nodes)(module)!.bounds
    // WebIFC returns Y-up meshes. Parent yaw is +90 degrees; the child is one metre along local X.
    const expectedMin = [3 + bounds[2], 1 + bounds[1], -5 - bounds[3]]
    const expectedMax = [3 + bounds[5], 1 + bounds[4], -5 - bounds[0]]
    for (let axis = 0; axis < 3; axis++) {
      expect(min[axis]!).toBeCloseTo(expectedMin[axis]!, 5)
      expect(max[axis]!).toBeCloseTo(expectedMax[axis]!, 5)
    }
  } finally {
    api.CloseModel(model)
    api.Dispose()
  }
})

test('rendered meshes take precedence over headless builders', () => {
  const { nodes, module } = fixture()
  const buildGeometry = createBuiltinGeometryBuilder(nodes)
  const plain = buildGeometry(module)!
  expect(plain.parts.length).toBeGreaterThan(0)
  const first = buildIfcExport({ nodes, buildGeometry })
  // A supplied rendered triangle is in world coordinates and must bypass the builder for that node.
  const meshes = new Map([
    [module.id, [{ positions: [40, 0, 0, 41, 0, 0, 40, 1, 0], indices: [0, 1, 2] }]],
  ])
  const second = buildIfcExport({
    nodes,
    meshes,
    buildGeometry: (node) => {
      if (node.id === module.id) throw new Error('Rendered source must take precedence')
      return buildGeometry(node)
    },
  })
  expect(second.summary.skipped).toEqual([])
  expect(second.ifc).not.toBe(first.ifc)
})
