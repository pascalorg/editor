import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ItemNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  StairNode,
  StairSegmentNode,
  scriptSource,
} from '@pascal-app/core'
import { ProceduralItemNode, shelfRecipe } from '@pascal-app/core/procedural-items'
import { compileGeometryScript } from '@pascal-app/geometry-script'
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'

test('headless IFC carries roof shells, stair roles, declarative items and every script instance', async () => {
  const level = LevelNode.parse({ id: 'level_wave2' })
  const roof = RoofNode.parse({ parentId: level.id, position: [0, 3, 0] })
  const segment = RoofSegmentNode.parse({ parentId: roof.id, width: 8, depth: 6 })
  const painted = RoofSegmentNode.parse({
    parentId: roof.id,
    position: [10, 0, 0],
    topMaterialPreset: '#ff0000',
  })
  roof.children = [segment.id, painted.id]
  const stair = StairNode.parse({
    parentId: level.id,
    totalRise: 3,
    railingMode: 'both',
    railingPath: 'continuous',
    handrail: {},
  })
  const flight = StairSegmentNode.parse({ parentId: stair.id, height: 3 })
  const landing = StairSegmentNode.parse({ parentId: stair.id, segmentType: 'landing', height: 0 })
  stair.children = [flight.id, landing.id]
  const item = ProceduralItemNode.parse({
    parentId: level.id,
    recipe: shelfRecipe,
    position: [20, 0, 0],
  })
  const compiled = await compileGeometryScript({
    code: `import * as THREE from 'three'; export function build(){const m=new THREE.InstancedMesh(new THREE.BoxGeometry(1,2,1),new THREE.MeshStandardMaterial(),3);for(let i=0;i<3;i++)m.setMatrixAt(i,new THREE.Matrix4().makeTranslation(i*4,1,0));return m}`,
  })
  const scripted = ItemNode.parse({
    parentId: level.id,
    position: [30, 0, 0],
    source: scriptSource(compiled),
    asset: {
      id: 'script',
      name: 'Script fixture',
      category: 'fixture',
      thumbnail: '',
      src: 'https://example.com/script.glb',
      dimensions: [9, 2, 1],
    },
  })
  const nodes = Object.fromEntries(
    [level, roof, segment, painted, stair, flight, landing, item, scripted].map((node) => [
      node.id,
      node,
    ]),
  )
  const buildGeometry = createBuiltinGeometryBuilder(
    nodes,
    new Map([[compiled.sha256, compiled.geometry!]]),
  )
  const result = buildIfcExport({ nodes, buildGeometry })
  expect(result.summary.skipped).toEqual([])
  expect(result.summary.elements.IFCROOF).toBe(1)
  expect(result.summary.elements.IFCSTAIR).toBe(1)
  expect(result.summary.elements.IFCSTAIRFLIGHT).toBe(1)
  expect(result.summary.elements.IFCRAILING).toBe(2)
  expect(result.summary.elements.IFCFURNISHINGELEMENT).toBe(2)
  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(result.ifc))
  try {
    const tags = new Set<string>()
    let triangles = 0,
      minX = Infinity,
      maxX = -Infinity
    api.StreamAllMeshes(model, (mesh) => {
      const tag = api.GetLine(model, mesh.expressID).Tag?.value
      if (tag) tags.add(tag)
      if (tag !== scripted.id) return
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const placed = mesh.geometries.get(i),
          m = placed.flatTransformation,
          g = api.GetGeometry(model, placed.geometryExpressID)
        triangles += g.GetIndexDataSize() / 3
        const vertices = api.GetVertexArray(g.GetVertexData(), g.GetVertexDataSize())
        for (let j = 0; j < vertices.length; j += 6) {
          const x = m[0] * vertices[j]! + m[4] * vertices[j + 1]! + m[8] * vertices[j + 2]! + m[12]
          minX = Math.min(minX, x)
          maxX = Math.max(maxX, x)
        }
        g.delete()
      }
    })
    expect(tags.has(painted.id)).toBe(true)
    expect(tags.has(flight.id)).toBe(true)
    expect(tags.has(landing.id)).toBe(true)
    expect(tags.has(item.id)).toBe(true)
    expect(triangles).toBe(36)
    expect(minX).toBeCloseTo(25.5, 5)
    expect(maxX).toBeCloseTo(34.5, 5)
    // The unpainted segment is represented exactly once, inside its merged shell.
    expect(tags.has(segment.id)).toBe(false)
  } finally {
    api.CloseModel(model)
    api.Dispose()
  }
})
