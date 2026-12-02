import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BeamNode,
  BoxVentNode,
  ChimneyNode,
  CupolaNode,
  DormerNode,
  DownspoutNode,
  EyebrowVentNode,
  FenceGateNode,
  FenceNode,
  FenceOpeningNode,
  GutterNode,
  LevelNode,
  RidgeVentNode,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  SolarPanelNode,
  scriptSource,
  TurbineVentNode,
  WindowNode,
} from '@pascal-app/core'
import { compileGeometryScript } from '@pascal-app/geometry-script'
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'

async function inspectIfcMeshesByTag(ifc: string) {
  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(ifc))
  const byTag = new Map<
    string,
    {
      type: number
      predefinedType?: string
      triangles: number
      min: [number, number, number]
      max: [number, number, number]
    }
  >()
  try {
    api.StreamAllMeshes(model, (mesh) => {
      const line = api.GetLine(model, mesh.expressID)
      const tag = line.Tag?.value as string | undefined
      if (!tag) return
      const entry = byTag.get(tag) ?? {
        type: line.type,
        predefinedType: line.PredefinedType?.value,
        triangles: 0,
        min: [Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity],
      }
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const placed = mesh.geometries.get(i)
        const m = placed.flatTransformation
        const g = api.GetGeometry(model, placed.geometryExpressID)
        entry.triangles += g.GetIndexDataSize() / 3
        const verts = api.GetVertexArray(g.GetVertexData(), g.GetVertexDataSize())
        for (let j = 0; j < verts.length; j += 6) {
          const vx = verts[j]!,
            vy = verts[j + 1]!,
            vz = verts[j + 2]!
          for (let axis = 0; axis < 3; axis++) {
            const v = m[axis]! * vx + m[axis + 4]! * vy + m[axis + 8]! * vz + m[axis + 12]!
            entry.min[axis] = Math.min(entry.min[axis]!, v)
            entry.max[axis] = Math.max(entry.max[axis]!, v)
          }
        }
        g.delete()
      }
      byTag.set(tag, entry)
    })
  } finally {
    api.CloseModel(model)
    api.Dispose()
  }
  return byTag
}

test('headless IFC carries all wave 3 kinds in accurate world poses without viewer meshes', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const roof = RoofNode.parse({ parentId: level.id, position: [0, 3, 0] })
  const segment = RoofSegmentNode.parse({
    parentId: roof.id,
    width: 10,
    depth: 8,
    pitch: 30,
    wallHeight: 0.4,
    overhang: 0.4,
  })

  // Wave 3 roof accessories on the sloped segment:
  const solar = SolarPanelNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [-2, 0.2, 1.5], // stale Y=0.2 must be replaced with live slope surfaceY!
    mountingType: 'tilted',
    tiltAngle: 15,
  })
  const boxVent = BoxVentNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [-3, 1.8, -1.5],
  })
  const eyebrowVent = EyebrowVentNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [-1, 1.8, -1.5],
  })
  const ridgeVent = RidgeVentNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [0, 0.1, 0], // stale Y=0.1 must snap up to live ridgeY!
    length: 4,
  })
  const turbineVent = TurbineVentNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [2, 1.8, -1.5],
  })
  const cupola = CupolaNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [3.5, 1.8, 1.5],
  })
  const chimney = ChimneyNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [2.5, 5.0, 1.5], // stale Y=5.0 must anchor at y=0 in segment space!
    flueCount: 2,
  })
  const gutter = GutterNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [0, 9.0, 4.4], // stale Y=9.0 must resolve to live eaveY!
    length: 10,
    outlets: [{ id: 'out_w3', offset: 2.0, diameter: 0.08 }],
  })
  const downspout = DownspoutNode.parse({
    parentId: segment.id,
    gutterId: gutter.id,
    outletId: 'out_w3',
    length: 3.0,
  })
  const dormer = DormerNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [0, 0.8, 2.0],
    width: 2.0,
    depth: 1.8,
    height: 1.5,
  })
  const dormerWinScript = await compileGeometryScript({
    code: `import * as THREE from 'three'; export function build(){ const m = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.9, 0.1), new THREE.MeshStandardMaterial()); m.position.y = 0.45; return m }`,
  })
  const dormerWindow = WindowNode.parse({
    parentId: dormer.id,
    dormerId: dormer.id,
    dormerFace: 'front',
    position: [0, 0.8, 0],
    width: 0.9,
    height: 0.9,
    source: scriptSource(dormerWinScript),
  })
  dormer.children = [dormerWindow.id]

  segment.children = [
    solar.id,
    boxVent.id,
    eyebrowVent.id,
    ridgeVent.id,
    turbineVent.id,
    cupola.id,
    chimney.id,
    gutter.id,
    downspout.id,
    dormer.id,
  ]
  roof.children = [segment.id]

  // Elevated beam + deck-lifted fence with gate & framed opening:
  const beam = BeamNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [5, 0],
    topElevation: 2.8,
    depth: 0.3,
    width: 0.15,
  })
  const deck = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [10, 0],
      [16, 0],
      [16, 4],
      [10, 4],
    ],
    elevation: 0.8,
  })
  const fence = FenceNode.parse({
    parentId: level.id,
    start: [10, 0],
    end: [16, 0],
    supportSlabId: deck.id,
    height: 1.2,
    style: 'picket',
  })
  const gate = FenceGateNode.parse({
    parentId: fence.id,
    center: 2.0,
    width: 1.1,
  })
  const opening = FenceOpeningNode.parse({
    parentId: fence.id,
    center: 4.5,
    width: 1.0,
  })
  fence.children = [gate.id, opening.id]

  level.children = [roof.id, beam.id, deck.id, fence.id]

  const allNodes = [
    level,
    roof,
    segment,
    solar,
    boxVent,
    eyebrowVent,
    ridgeVent,
    turbineVent,
    cupola,
    chimney,
    gutter,
    downspout,
    dormer,
    dormerWindow,
    beam,
    deck,
    fence,
    gate,
    opening,
  ]
  const nodes = Object.fromEntries(allNodes.map((n) => [n.id, n]))

  const result = buildIfcExport({
    nodes,
    buildGeometry: createBuiltinGeometryBuilder(
      nodes,
      new Map([[dormerWinScript.sha256, dormerWinScript.geometry!]]),
    ),
  })

  expect(result.summary.skipped).toEqual([])
  expect(result.summary.elements.IFCBEAM).toBe(1)
  expect(result.summary.elements.IFCCHIMNEY).toBe(1)
  expect(result.summary.elements.IFCSOLARDEVICE).toBe(1)
  expect(result.summary.elements.IFCPIPESEGMENT).toBe(2) // gutter + downspout
  expect(result.summary.elements.IFCRAILING).toBe(3) // fence + gate + framed opening

  const meshes = await inspectIfcMeshesByTag(result.ifc)

  const beamEntry = meshes.get(beam.id)!
  expect(beamEntry.type).toBe(WebIFC.IFCBEAM)
  expect(beamEntry.predefinedType).toBe('BEAM')
  expect(beamEntry.triangles).toBeGreaterThan(0)
  expect(beamEntry.min[0]).toBeCloseTo(0, 2)
  expect(beamEntry.max[0]).toBeCloseTo(5, 2)
  expect(beamEntry.min[1]).toBeCloseTo(2.5, 2)
  expect(beamEntry.max[1]).toBeCloseTo(2.8, 2)

  const solarEntry = meshes.get(solar.id)!
  expect(solarEntry.type).toBe(WebIFC.IFCSOLARDEVICE)
  expect(solarEntry.predefinedType).toBe('SOLARPANEL')
  expect(solarEntry.triangles).toBeGreaterThan(0)
  // Stale Y=0.2 would place the panel near y=3.2; live roof slope sits around y=3.9..5.1.
  expect(solarEntry.min[1]).toBeGreaterThan(3.7)
  expect(solarEntry.max[1]).toBeGreaterThan(4.5)

  const ridgeEntry = meshes.get(ridgeVent.id)!
  expect(ridgeEntry.triangles).toBeGreaterThan(0)
  expect(ridgeEntry.min[1]).toBeGreaterThan(5.5)

  const chimneyEntry = meshes.get(chimney.id)!
  expect(chimneyEntry.type).toBe(WebIFC.IFCCHIMNEY)
  expect(chimneyEntry.triangles).toBeGreaterThan(0)
  expect(chimneyEntry.min[1]).toBeGreaterThan(3.0)
  expect(chimneyEntry.min[1]).toBeLessThan(6.5)

  const gutterEntry = meshes.get(gutter.id)!
  expect(gutterEntry.type).toBe(WebIFC.IFCPIPESEGMENT)
  expect(gutterEntry.predefinedType).toBe('GUTTER')
  expect(gutterEntry.triangles).toBeGreaterThan(0)
  expect(gutterEntry.min[1]).toBeGreaterThan(2.8)
  expect(gutterEntry.max[1]).toBeLessThan(3.6)

  const dsEntry = meshes.get(downspout.id)!
  expect(dsEntry.type).toBe(WebIFC.IFCPIPESEGMENT)
  expect(dsEntry.predefinedType).toBe('RIGIDSEGMENT')
  expect(dsEntry.triangles).toBeGreaterThan(0)
  expect(dsEntry.min[0]).toBeGreaterThan(1.7)
  expect(dsEntry.max[0]).toBeLessThan(2.3)
  expect(dsEntry.min[1]).toBeLessThan(0.5)
  expect(dsEntry.max[1]).toBeGreaterThan(2.9)

  for (const acc of [boxVent, eyebrowVent, turbineVent, cupola, dormer]) {
    const entry = meshes.get(acc.id)!
    expect(entry).toBeDefined()
    expect(entry.triangles).toBeGreaterThan(0)
  }

  // Dormer-hosted window lands near dormer front face (world y > 4.0).
  const dormerWinEntry = meshes.get(dormerWindow.id)!
  expect(dormerWinEntry).toBeDefined()
  expect(dormerWinEntry.triangles).toBeGreaterThan(0)
  expect(dormerWinEntry.min[1]).toBeGreaterThan(4.0)

  // Fence, gate, and framed opening stand on the deck at elevation 0.8, X in [10, 16].
  const fenceEntry = meshes.get(fence.id)!
  expect(fenceEntry.type).toBe(WebIFC.IFCRAILING)
  expect(fenceEntry.min[0]).toBeCloseTo(10, 0)
  expect(fenceEntry.max[0]).toBeCloseTo(16, 0)
  expect(fenceEntry.min[1]).toBeCloseTo(0.8, 2)
  expect(fenceEntry.max[1]).toBeGreaterThan(1.9)

  const gateEntry = meshes.get(gate.id)!
  expect(gateEntry.type).toBe(WebIFC.IFCRAILING)
  expect(gateEntry.triangles).toBeGreaterThan(0)
  expect(gateEntry.min[1]).toBeGreaterThanOrEqual(0.79)
  expect(gateEntry.min[0]).toBeGreaterThan(11.3)
  expect(gateEntry.max[0]).toBeLessThan(12.7)

  const openingEntry = meshes.get(opening.id)!
  expect(openingEntry.type).toBe(WebIFC.IFCRAILING)
  expect(openingEntry.triangles).toBeGreaterThan(0)
  expect(openingEntry.min[1]).toBeCloseTo(0.8, 2)
})

test('headless IFC resolves automatic slab support for curved fences without supportSlabId', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const slab = SlabNode.parse({
    parentId: level.id,
    elevation: 1.0,
    polygon: [
      [0, -2],
      [6, -2],
      [6, 4],
      [0, 4],
    ],
  })
  const curvedFence = FenceNode.parse({
    parentId: level.id,
    start: [1, 0],
    end: [5, 0],
    path: [
      [1, 0],
      [3, 1.5],
      [5, 0],
    ],
    surfaceMode: 'auto',
    height: 1.2,
    style: 'picket',
  })
  level.children = [slab.id, curvedFence.id]
  const nodes = Object.fromEntries([level, slab, curvedFence].map((n) => [n.id, n]))

  const result = buildIfcExport({
    nodes,
    buildGeometry: createBuiltinGeometryBuilder(nodes),
  })
  expect(result.summary.skipped).toEqual([])
  const meshes = await inspectIfcMeshesByTag(result.ifc)
  const fenceEntry = meshes.get(curvedFence.id)!
  expect(fenceEntry).toBeDefined()
  expect(fenceEntry.type).toBe(WebIFC.IFCRAILING)
  expect(fenceEntry.triangles).toBeGreaterThan(0)
  expect(fenceEntry.min[1]).toBeCloseTo(1.0, 2)
  expect(fenceEntry.max[1]).toBeGreaterThan(2.1)
})
