import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CeilingNode,
  DoorNode,
  ItemNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  StairNode,
  StairSegmentNode,
  scriptSource,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { ProceduralItemNode, parseRecipe, shelfRecipe } from '@pascal-app/core/procedural-items'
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

test('defect 8: empty and all-painted roofs do not emit degenerate IFC roof slabs', () => {
  const level = LevelNode.parse({ id: 'level_d8' })
  const emptyRoof = RoofNode.parse({ id: 'roof_d8_empty', parentId: level.id, position: [0, 3, 0] })
  const paintedRoof = RoofNode.parse({
    id: 'roof_d8_painted',
    parentId: level.id,
    position: [10, 3, 0],
  })
  const paintedSeg = RoofSegmentNode.parse({
    id: 'rseg_d8_painted',
    parentId: paintedRoof.id,
    topMaterialPreset: '#cc3333',
  })
  paintedRoof.children = [paintedSeg.id]
  level.children = [emptyRoof.id, paintedRoof.id]
  const nodes = Object.fromEntries(
    [level, emptyRoof, paintedRoof, paintedSeg].map((n) => [n.id, n]),
  )
  const result = buildIfcExport({
    nodes,
    buildGeometry: createBuiltinGeometryBuilder(nodes),
  })
  // Empty roof is skipped (no IFCROOF, no IFCSLAB).
  expect(result.summary.skipped).toEqual([
    { nodeId: emptyRoof.id, type: 'roof', reason: 'no-geometry' },
  ])
  // All-painted roof emits 1 IFCROOF and ONLY 1 IFCSLAB (for the painted segment, not a 0-area merged placeholder).
  expect(result.summary.elements.IFCROOF).toBe(1)
  expect(result.summary.elements.IFCSLAB).toBe(1)
})

async function meshWorldBoundsByTag(ifc: string) {
  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(ifc))
  const byTag = new Map<
    string,
    { triangles: number; min: [number, number, number]; max: [number, number, number] }
  >()
  try {
    api.StreamAllMeshes(model, (mesh) => {
      const tag = api.GetLine(model, mesh.expressID).Tag?.value as string | undefined
      if (!tag) return
      const entry = byTag.get(tag) ?? {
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

test('defect 11a: headless IFC applies instanceMatrices even when localMatrix is omitted', async () => {
  const level = LevelNode.parse({ id: 'level_d11a' })
  const item = ItemNode.parse({
    id: 'item_d11a',
    parentId: level.id,
    position: [0, 0, 0],
    asset: {
      id: 'inst',
      name: 'Instanced',
      category: 'fixture',
      thumbnail: '',
      src: 'https://example.com/inst.glb',
      dimensions: [1, 1, 1],
    },
  })
  const nodes = { [level.id]: level, [item.id]: item }
  // Two instances at x=0 and x=10, deliberately with `localMatrix: undefined`.
  const instancedPlain: PlainGeometryResult = {
    parts: [
      {
        partId: 'inst-0',
        materialSlot: 'body',
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        indices: new Uint16Array([0, 1, 2]),
        instanceMatrices: new Float32Array([
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0,
          0, 1,
        ]),
        bounds: [0, 0, 0, 1, 1, 0],
      },
    ],
    materialSlots: [{ slotId: 'body' }],
    bounds: [0, 0, 0, 11, 1, 0],
    geometryHash: 'inst-no-local',
    detail: 'high',
    depsVersion: 'test',
  }
  const result = buildIfcExport({
    nodes,
    buildGeometry: (node) => (node.id === item.id ? instancedPlain : undefined),
  })
  const bounds = await meshWorldBoundsByTag(result.ifc)
  const entry = bounds.get(item.id)!
  expect(entry.triangles).toBe(2)
  expect(entry.min[0]).toBeCloseTo(0, 4)
  expect(entry.max[0]).toBeCloseTo(11, 4)
})

test('defect 11b: headless IFC places hosted procedural and scripted items like the viewer', async () => {
  const level = LevelNode.parse({ id: 'level_d11b', height: 3 })
  // Wall running along +Z from (5, 2) to (5, 10) (yaw = -PI/2).
  const wall = WallNode.parse({
    id: 'wall_d11b',
    parentId: level.id,
    start: [5, 2],
    end: [5, 10],
    thickness: 0.2,
    height: 3,
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_d11b',
    parentId: level.id,
    polygon: [
      [-4, -4],
      [12, -4],
      [12, 12],
      [-4, 12],
    ],
  })
  // Ceiling-mounted procedural item with reference at top (y = 1.8).
  const ceilingRecipe = parseRecipe({
    ...shelfRecipe,
    mounting: { attachTo: 'ceiling', reference: 'top' },
    surfaces: [{ id: 'top', label: 'Top', position: [0, 'height', 0], size: [0.2, 0.2] }],
  })
  const hanging = ProceduralItemNode.parse({
    id: 'procedural-item_hanging',
    parentId: ceiling.id,
    recipe: ceilingRecipe,
    position: [1, 0, 2],
  })
  // Wall-mounted procedural item with mounting reference at back (z = -0.2, facing -Z).
  const wallRecipe = parseRecipe({
    ...shelfRecipe,
    mounting: { attachTo: 'wall-side', reference: 'back' },
    surfaces: [
      {
        id: 'back',
        label: 'Back',
        position: [0, 0, -0.2],
        rotation: [-Math.PI / 2, 0, 0],
        size: [0.2, 0.2],
      },
    ],
  })
  const wallShelf = ProceduralItemNode.parse({
    id: 'procedural-item_wall',
    parentId: wall.id,
    wallId: wall.id,
    side: 'front',
    recipe: wallRecipe,
    position: [3, 1.0, 0],
  })
  // Shelf on floor hosting a child procedural item on an attachment surface at [0.3, 0.9, 0].
  const floorShelfRecipe = parseRecipe({
    ...shelfRecipe,
    surfaces: [{ id: 'deck', label: 'Deck', position: [0.3, 0.9, 0], size: [0.6, 0.3] }],
  })
  const floorShelf = ProceduralItemNode.parse({
    id: 'procedural-item_shelf',
    parentId: level.id,
    recipe: floorShelfRecipe,
    position: [0, 0, 0],
  })
  const onShelf = ProceduralItemNode.parse({
    id: 'procedural-item_on_shelf',
    parentId: floorShelf.id,
    recipe: shelfRecipe,
    position: [0, 0, 0],
  })
  floorShelf.children = [onShelf.id]
  floorShelf.attachments = { [onShelf.id]: 'deck' }

  // Wall-hosted scripted ItemNode placed 4 m along the +Z wall at y=1.5.
  const boxCompiled = await compileGeometryScript({
    code: `import * as THREE from 'three'; export function build(){ const m = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.2), new THREE.MeshStandardMaterial()); m.position.y = 0.2; return m }`,
  })
  const wallScripted = ItemNode.parse({
    id: 'item_wall_scripted',
    parentId: wall.id,
    position: [4, 1.5, 0],
    source: scriptSource(boxCompiled),
    asset: {
      id: 'wall_s',
      name: 'Wall fixture',
      category: 'fixture',
      thumbnail: '',
      src: 'https://example.com/wall.glb',
      dimensions: [0.4, 0.4, 0.2],
    },
  })

  wall.children = [wallShelf.id, wallScripted.id]
  ceiling.children = [hanging.id]
  level.children = [wall.id, ceiling.id, floorShelf.id]
  const nodes = Object.fromEntries(
    [level, wall, ceiling, hanging, wallShelf, floorShelf, onShelf, wallScripted].map((n) => [
      n.id,
      n,
    ]),
  )
  const buildGeometry = createBuiltinGeometryBuilder(
    nodes,
    new Map([[boxCompiled.sha256, boxCompiled.geometry!]]),
  )
  const result = buildIfcExport({ nodes, buildGeometry })
  const bounds = await meshWorldBoundsByTag(result.ifc)

  // WebIFC returns Y-up coordinates (x, y_up, z).
  // Auto ceiling sits at level.height (3) - CEILING_CLAMP_MARGIN (0.01) - CEILING_DRAW_OFFSET (0.01) = 2.98;
  // hanging item top sits at 2.98 so bottom is 2.98 - 1.8 = 1.18.
  const hangingBounds = bounds.get(hanging.id)!
  expect(hangingBounds.max[1]).toBeCloseTo(2.98, 2)
  expect(hangingBounds.min[1]).toBeCloseTo(1.18, 2)

  // Wall runs from (5, 2) to (5, 10) along +Z; wallShelf is 3m along wall -> world z = 5, front face at x = 5 - 0.1 = 4.9 (extending to 4.5).
  const wallShelfBounds = bounds.get(wallShelf.id)!
  expect(wallShelfBounds.min[2]).toBeCloseTo(5 - 0.6, 2)
  expect(wallShelfBounds.max[2]).toBeCloseTo(5 + 0.6, 2)
  expect(wallShelfBounds.max[0]).toBeCloseTo(4.9, 2)
  expect(wallShelfBounds.min[0]).toBeCloseTo(4.5, 2)

  // Shelf-attached child sits on the shelf attachment surface (y > 0.1, NOT y = 0).
  const onShelfBounds = bounds.get(onShelf.id)!
  expect(onShelfBounds.min[1]).toBeGreaterThan(0.1)

  // Wall-hosted scripted item is 4m along wall from (5, 2) -> world x = 5, z = 6, y ∈ [1.5, 1.9].
  const wallScriptedBounds = bounds.get(wallScripted.id)!
  expect(wallScriptedBounds.min[0]).toBeCloseTo(4.9, 2)
  expect(wallScriptedBounds.max[0]).toBeCloseTo(5.1, 2)
  expect(wallScriptedBounds.min[1]).toBeCloseTo(1.5, 2)
  expect(wallScriptedBounds.max[1]).toBeCloseTo(1.9, 2)
  expect(wallScriptedBounds.min[2]).toBeCloseTo(5.8, 2)
  expect(wallScriptedBounds.max[2]).toBeCloseTo(6.2, 2)
})

test('defect 11c: headless IFC exports script geometry for scripted doors and windows', async () => {
  const level = LevelNode.parse({ id: 'level_d11c', height: 3 })
  const wall = WallNode.parse({
    id: 'wall_d11c',
    parentId: level.id,
    start: [0, 0],
    end: [8, 0],
    thickness: 0.2,
    height: 3,
  })
  // Build distinctive 2-box scripted door & window (24 triangles each, vs 12 for the generic panel fallback).
  const doorCompiled = await compileGeometryScript({
    code: `import * as THREE from 'three'; export function build(){ const g = new THREE.Group(); const a = new THREE.Mesh(new THREE.BoxGeometry(0.9, 2.1, 0.08), new THREE.MeshStandardMaterial()); a.position.y = 1.05; const b = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.2, 0.16), new THREE.MeshStandardMaterial()); b.position.set(0.3, 1.0, 0); g.add(a, b); return g }`,
  })
  const windowCompiled = await compileGeometryScript({
    code: `import * as THREE from 'three'; export function build(){ const g = new THREE.Group(); const a = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.0, 0.1), new THREE.MeshStandardMaterial()); a.position.y = 0.5; const b = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.06, 0.14), new THREE.MeshStandardMaterial()); b.position.y = 0.03; g.add(a, b); return g }`,
  })
  const door = DoorNode.parse({
    id: 'door_d11c',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.05, 0],
    width: 0.9,
    height: 2.1,
    source: scriptSource(doorCompiled),
  })
  const win = WindowNode.parse({
    id: 'window_d11c',
    parentId: wall.id,
    wallId: wall.id,
    position: [5.5, 1.5, 0],
    width: 1.2,
    height: 1.0,
    source: scriptSource(windowCompiled),
  })
  wall.children = [door.id, win.id]
  level.children = [wall.id]
  const nodes = Object.fromEntries([level, wall, door, win].map((n) => [n.id, n]))
  const buildGeometry = createBuiltinGeometryBuilder(
    nodes,
    new Map([
      [doorCompiled.sha256, doorCompiled.geometry!],
      [windowCompiled.sha256, windowCompiled.geometry!],
    ]),
  )
  const result = buildIfcExport({ nodes, buildGeometry })
  expect(result.summary.elements.IFCDOOR).toBe(1)
  expect(result.summary.elements.IFCWINDOW).toBe(1)
  const bounds = await meshWorldBoundsByTag(result.ifc)

  const doorEntry = bounds.get(door.id)!
  expect(doorEntry.triangles).toBe(24)
  expect(doorEntry.min[0]).toBeCloseTo(1.55, 2)
  expect(doorEntry.max[0]).toBeCloseTo(2.45, 2)
  expect(doorEntry.min[1]).toBeCloseTo(0, 2)
  expect(doorEntry.max[1]).toBeCloseTo(2.1, 2)

  const winEntry = bounds.get(win.id)!
  expect(winEntry.triangles).toBe(24)
  expect(winEntry.min[0]).toBeCloseTo(4.9, 2)
  expect(winEntry.max[0]).toBeCloseTo(6.1, 2)
  expect(winEntry.min[1]).toBeCloseTo(1.0, 2)
  expect(winEntry.max[1]).toBeCloseTo(2.0, 2)
})
