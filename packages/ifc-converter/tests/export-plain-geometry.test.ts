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
  ItemNode,
  LevelNode,
  LinesetNode,
  LiquidLineNode,
  PipeFittingNode,
  PipeSegmentNode,
  PipeTrapNode,
  resolveMaterial,
  ShelfNode,
} from '@pascal-app/core'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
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

function tetrahedron(): PlainGeometryResult {
  // Outward-wound unit tetrahedron (signed volume > 0).
  return {
    detail: 'high',
    depsVersion: '1',
    geometryHash: 'tetra',
    bounds: [0, 0, 0, 1, 1, 1],
    materialSlots: [
      { slotId: 'visible', default: { color: '#abcdef', metalness: 0, roughness: 0.5 } },
      {
        slotId: 'hitbox',
        shader: 'basic',
        parameters: { colorWrite: false, depthWrite: false, transparent: true, opacity: 0 },
        default: { color: '#ffffff', metalness: 0, roughness: 1, opacity: 0, transparent: true },
      },
    ],
    groups: [
      {
        id: 'root',
        name: 'root',
        matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        visible: true,
      },
      {
        id: 'hidden-group',
        parentId: 'root',
        name: 'hidden',
        matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        visible: false,
      },
    ],
    parts: [
      {
        partId: 'solid',
        parentId: 'root',
        materialSlot: 'visible',
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
        indices: new Uint16Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]),
        bounds: [0, 0, 0, 1, 1, 1],
      },
      {
        partId: 'under-hidden-group',
        parentId: 'hidden-group',
        materialSlot: 'visible',
        positions: new Float32Array([5, 0, 0, 6, 0, 0, 5, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        bounds: [5, 0, 0, 6, 1, 0],
      },
      {
        partId: 'hitbox-part',
        parentId: 'root',
        materialSlot: 'hitbox',
        positions: new Float32Array([9, 0, 0, 10, 0, 0, 9, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        bounds: [9, 0, 0, 10, 1, 0],
      },
    ],
  }
}

test('headless export skips hidden groups and colorWrite:false hitboxes, flips mirrored winding, and resolves presets', () => {
  const level = LevelNode.parse({ id: 'level_vis', height: 3 })
  const block = BlockNode.parse({ id: 'block_vis', parentId: level.id })
  const mirrored = BlockNode.parse({ id: 'block_mirror', parentId: level.id })
  const presetBlock = BlockNode.parse({ id: 'block_preset', parentId: level.id })
  const shortHexBlock = BlockNode.parse({ id: 'block_short_hex', parentId: level.id })
  const opaqueBlock = BlockNode.parse({ id: 'block_opaque', parentId: level.id })
  const roleBlock = BlockNode.parse({ id: 'block_role', parentId: level.id })

  const nodes: Record<string, AnyNode> = {
    [level.id]: level,
    [block.id]: block,
    [mirrored.id]: mirrored,
    [presetBlock.id]: presetBlock,
    [shortHexBlock.id]: shortHexBlock,
    [opaqueBlock.id]: opaqueBlock,
    [roleBlock.id]: roleBlock,
  }

  const baseTetra = tetrahedron()
  const mirroredTetra: PlainGeometryResult = {
    ...tetrahedron(),
    parts: [
      {
        ...baseTetra.parts[0]!,
        // Reflection along X (determinant = -1).
        localMatrix: new Float64Array([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      },
    ],
  }
  const singleTri = (slot: PlainGeometryResult['materialSlots'][number]): PlainGeometryResult => ({
    detail: 'high',
    depsVersion: '1',
    geometryHash: slot.slotId,
    bounds: [0, 0, 0, 1, 1, 0],
    materialSlots: [slot],
    parts: [
      {
        partId: 'tri',
        materialSlot: slot.slotId,
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        bounds: [0, 0, 0, 1, 1, 0],
      },
    ],
  })

  const buildGeometry = (node: AnyNode): PlainGeometryResult | undefined => {
    if (node.id === block.id) return baseTetra
    if (node.id === mirrored.id) return mirroredTetra
    if (node.id === presetBlock.id)
      return singleTri({ slotId: 'wood', material: { preset: 'wood' } })
    if (node.id === shortHexBlock.id) return singleTri({ slotId: 'red', materialRef: '#f00' })
    if (node.id === opaqueBlock.id)
      return singleTri({
        slotId: 'opaque',
        material: {
          preset: 'custom',
          properties: { color: '#336699', opacity: 0.3, transparent: false },
        },
      })
    if (node.id === roleBlock.id)
      return singleTri({ slotId: 'role', shader: 'default', surfaceRole: 'wall' })
    return undefined
  }

  const { ifc } = buildIfcExport({ nodes, buildGeometry })

  // 1. Only 1 IFCTRIANGULATEDFACESET for `block_vis` (hidden group and colorWrite:false hitbox skipped).
  const visMatch = ifc.match(/IFCTRIANGULATEDFACESET\(#(\d+),/g) ?? []
  // 6 blocks × 1 visible part each = 6 face sets (NOT 8).
  expect(visMatch).toHaveLength(6)

  // 2. Mirrored tetrahedron must have positive signed volume in IFC coordinates (flipped winding).
  // Parse all IFCTRIANGULATEDFACESETs + IFCCARTESIANPOINTLIST3Ds and check signed volume of both tetrahedra.
  const pointLists = new Map<number, [number, number, number][]>()
  for (const match of ifc.matchAll(/#(\d+)=IFCCARTESIANPOINTLIST3D\(\((.+)\)\);/g)) {
    const id = Number(match[1])
    const pts: [number, number, number][] = []
    for (const pt of match[2]!.matchAll(/\(([^,]+),([^,]+),([^)]+)\)/g)) {
      pts.push([Number(pt[1]), Number(pt[2]), Number(pt[3])])
    }
    pointLists.set(id, pts)
  }
  const volumes: number[] = []
  for (const match of ifc.matchAll(/IFCTRIANGULATEDFACESET\(#(\d+),\$,\$,\(([^;]+)\),/g)) {
    const pts = pointLists.get(Number(match[1]))!
    if (pts.length !== 4) continue
    let vol6 = 0
    for (const tri of match[2]!.matchAll(/\((\d+),(\d+),(\d+)\)/g)) {
      const a = pts[Number(tri[1]) - 1]!
      const b = pts[Number(tri[2]) - 1]!
      const c = pts[Number(tri[3]) - 1]!
      vol6 +=
        a[0] * (b[1] * c[2] - b[2] * c[1]) +
        a[1] * (b[2] * c[0] - b[0] * c[2]) +
        a[2] * (b[0] * c[1] - b[1] * c[0])
    }
    volumes.push(vol6 / 6)
  }
  expect(volumes).toHaveLength(2)
  for (const vol of volumes) expect(vol).toBeGreaterThan(0.1)

  // 3. Material resolution: wood preset color, #f00 short hex, transparent:false -> 0 transparency, surfaceRole wall.
  const woodColor = resolveMaterial({ preset: 'wood' }).color
  const woodR = Math.round((Number.parseInt(woodColor.slice(1, 3), 16) / 255) * 1000) / 1000
  const woodG = Math.round((Number.parseInt(woodColor.slice(3, 5), 16) / 255) * 1000) / 1000
  const woodB = Math.round((Number.parseInt(woodColor.slice(5, 7), 16) / 255) * 1000) / 1000
  expect(ifc).toContain(`IFCCOLOURRGB($,${woodR},${woodG},${woodB})`)
  // #f00 -> (1, 0, 0)
  expect(ifc).toContain('IFCCOLOURRGB($,1.,0.,0.)')
  // #336699 with transparent:false must have transparency 0 (not 0.7)
  const opaqueMatch = ifc.match(/#(\d+)=IFCCOLOURRGB\(\$,0\.2,0\.4,0\.6\);/)
  expect(opaqueMatch).not.toBeNull()
  expect(ifc).toContain(`IFCSURFACESTYLESHADING(#${opaqueMatch![1]},0.)`)
  // wall surfaceRole (#dcd6c7 -> 0.863, 0.839, 0.78)
  expect(ifc).toContain('IFCCOLOURRGB($,0.863,0.839,0.78)')
})

test('headless export omits gas cooktop knob hitboxes, resolves scene presets, and flips non-indexed mirrors', () => {
  const level = LevelNode.parse({ id: 'level_cooktop', height: 3 })
  const run = CabinetNode.parse({ parentId: level.id })
  const module = CabinetModuleNode.parse({
    parentId: run.id,
    stack: [{ id: 'cooktop', type: 'cooktop-gas' }],
  })
  run.children = [module.id]
  const sceneMatBlock = BlockNode.parse({ id: 'block_scene_preset', parentId: level.id })
  const nonIndexedMirror = BlockNode.parse({ id: 'block_non_indexed_mirror', parentId: level.id })

  const nodes: Record<string, AnyNode> = {
    [level.id]: level,
    [run.id]: run,
    [module.id]: module,
    [sceneMatBlock.id]: sceneMatBlock,
    [nonIndexedMirror.id]: nonIndexedMirror,
  }
  const builtin = createBuiltinGeometryBuilder(nodes)
  const visibleNonHitParts = (plain: PlainGeometryResult | undefined) => {
    if (!plain) return 0
    const hitSlots = new Set(
      plain.materialSlots
        .filter(
          (slot) => slot.parameters?.colorWrite === false || slot.parameters?.visible === false,
        )
        .map((slot) => slot.slotId),
    )
    const groups = new Map((plain.groups ?? []).map((g) => [g.id, g]))
    const isGroupVisible = (id: string | undefined): boolean => {
      let cur = id
      while (cur) {
        const g = groups.get(cur)
        if (!g) break
        if (g.visible === false) return false
        cur = g.parentId
      }
      return true
    }
    return plain.parts.filter(
      (part) =>
        part.visible !== false && isGroupVisible(part.parentId) && !hitSlots.has(part.materialSlot),
    ).length
  }
  const cooktopPlain = builtin(module)!
  const hitSlotIds = new Set(
    cooktopPlain.materialSlots
      .filter((slot) => slot.parameters?.colorWrite === false)
      .map((slot) => slot.slotId),
  )
  const hitPartCount = cooktopPlain.parts.filter((part) => hitSlotIds.has(part.materialSlot)).length
  expect(hitPartCount).toBeGreaterThan(0)
  const expectedCooktopVisible = visibleNonHitParts(cooktopPlain) + visibleNonHitParts(builtin(run))

  // Non-indexed outward unit tetrahedron mirrored along X.
  const basePts = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ] as const
  const triIdx = [0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]
  const nonIndexedPositions = new Float32Array(triIdx.length * 3)
  for (let i = 0; i < triIdx.length; i++) {
    const p = basePts[triIdx[i]!]!
    nonIndexedPositions[i * 3] = p[0]
    nonIndexedPositions[i * 3 + 1] = p[1]
    nonIndexedPositions[i * 3 + 2] = p[2]
  }

  const { ifc } = buildIfcExport({
    nodes,
    materials: {
      woodMat: {
        id: 'woodMat',
        name: 'Wood',
        material: { preset: 'wood' },
      },
    },
    buildGeometry: (node) => {
      if (node.id === sceneMatBlock.id) {
        return {
          detail: 'high',
          depsVersion: '1',
          geometryHash: 'scene_mat',
          bounds: [0, 0, 0, 1, 1, 0],
          materialSlots: [{ slotId: 'body', materialRef: 'scene:woodMat' }],
          parts: [
            {
              partId: 'tri',
              materialSlot: 'body',
              positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
              normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
              bounds: [0, 0, 0, 1, 1, 0],
            },
          ],
        }
      }
      if (node.id === nonIndexedMirror.id) {
        return {
          detail: 'high',
          depsVersion: '1',
          geometryHash: 'non_indexed_mirror',
          bounds: [-1, 0, 0, 0, 1, 1],
          materialSlots: [
            { slotId: 'body', default: { color: '#445566', metalness: 0, roughness: 0.5 } },
          ],
          parts: [
            {
              partId: 'tetra',
              materialSlot: 'body',
              positions: nonIndexedPositions,
              normals: new Float32Array(nonIndexedPositions.length),
              localMatrix: new Float64Array([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
              bounds: [-1, 0, 0, 0, 1, 1],
            },
          ],
        }
      }
      return builtin(node)
    },
  })

  // Total face sets = cooktop visible parts (no hitboxes) + 2 test blocks.
  const faceSets = ifc.match(/IFCTRIANGULATEDFACESET\(#(\d+),/g) ?? []
  expect(faceSets).toHaveLength(expectedCooktopVisible + 2)

  // Scene preset resolved to wood color.
  const woodColor = resolveMaterial({ preset: 'wood' }).color
  const woodR = Math.round((Number.parseInt(woodColor.slice(1, 3), 16) / 255) * 1000) / 1000
  const woodG = Math.round((Number.parseInt(woodColor.slice(3, 5), 16) / 255) * 1000) / 1000
  const woodB = Math.round((Number.parseInt(woodColor.slice(5, 7), 16) / 255) * 1000) / 1000
  expect(ifc).toContain(`IFCCOLOURRGB($,${woodR},${woodG},${woodB})`)

  // Non-indexed mirrored tetrahedron has positive signed volume (12 points = 4 triangles).
  const pointLists = new Map<number, [number, number, number][]>()
  for (const match of ifc.matchAll(/#(\d+)=IFCCARTESIANPOINTLIST3D\(\((.+)\)\);/g)) {
    const pts: [number, number, number][] = []
    for (const pt of match[2]!.matchAll(/\(([^,]+),([^,]+),([^)]+)\)/g)) {
      pts.push([Number(pt[1]), Number(pt[2]), Number(pt[3])])
    }
    pointLists.set(Number(match[1]), pts)
  }
  let foundMirrored = false
  for (const match of ifc.matchAll(/IFCTRIANGULATEDFACESET\(#(\d+),\$,\$,\(([^;]+)\),/g)) {
    const pts = pointLists.get(Number(match[1]))!
    if (pts.length !== 12) continue
    let vol6 = 0
    for (const tri of match[2]!.matchAll(/\((\d+),(\d+),(\d+)\)/g)) {
      const a = pts[Number(tri[1]) - 1]!
      const b = pts[Number(tri[2]) - 1]!
      const c = pts[Number(tri[3]) - 1]!
      vol6 +=
        a[0] * (b[1] * c[2] - b[2] * c[1]) +
        a[1] * (b[2] * c[0] - b[0] * c[2]) +
        a[2] * (b[0] * c[1] - b[1] * c[0])
    }
    if (Math.abs(vol6 / 6 - 1 / 6) < 0.01) foundMirrored = true
  }
  expect(foundMirrored).toBe(true)
})

test('headless export does not inherit scale from a scaled item host', async () => {
  const level = LevelNode.parse({ id: 'level_scale', height: 3 })
  const table = ItemNode.parse({
    id: 'item_scaled_table',
    parentId: level.id,
    position: [2, 0, 0],
    scale: [3, 2, 4],
    asset: {
      id: 'table',
      name: 'Table',
      category: 'furniture',
      thumbnail: '',
      src: 'https://example.com/table.glb',
      dimensions: [1, 1, 1],
    },
  })
  const child = BlockNode.parse({ id: 'block_on_table', parentId: table.id, position: [0, 1, 0] })
  table.children = [child.id]
  level.children = [table.id]
  const nodes: Record<string, AnyNode> = {
    [level.id]: level,
    [table.id]: table,
    [child.id]: child,
  }
  const { ifc } = buildIfcExport({
    nodes,
    buildGeometry: (node) =>
      node.id === child.id
        ? {
            detail: 'high',
            depsVersion: '1',
            geometryHash: 'unit_tri',
            bounds: [0, 0, 0, 1, 1, 0],
            materialSlots: [
              { slotId: 'body', default: { color: '#888888', metalness: 0, roughness: 0.5 } },
            ],
            parts: [
              {
                partId: 'tri',
                materialSlot: 'body',
                positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
                bounds: [0, 0, 0, 1, 1, 0],
              },
            ],
          }
        : undefined,
  })
  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(ifc))
  try {
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity
    api.StreamAllMeshes(model, (mesh) => {
      const tag = api.GetLine(model, mesh.expressID).Tag?.value
      if (tag !== child.id) return
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const placed = mesh.geometries.get(i),
          m = placed.flatTransformation
        const g = api.GetGeometry(model, placed.geometryExpressID)
        const v = api.GetVertexArray(g.GetVertexData(), g.GetVertexDataSize())
        for (let j = 0; j < v.length; j += 6) {
          const x = m[0] * v[j]! + m[4] * v[j + 1]! + m[8] * v[j + 2]! + m[12]
          const y = m[1] * v[j]! + m[5] * v[j + 1]! + m[9] * v[j + 2]! + m[13]
          minX = Math.min(minX, x)
          maxX = Math.max(maxX, x)
          minY = Math.min(minY, y)
          maxY = Math.max(maxY, y)
        }
        g.delete()
      }
    })
    // Width = 1 (not scaled by 3) at x in [2, 3]; height = 1 (not scaled by 2) at y in [1, 2].
    expect(maxX - minX).toBeCloseTo(1, 5)
    expect(minX).toBeCloseTo(2, 5)
    expect(maxY - minY).toBeCloseTo(1, 5)
    expect(minY).toBeCloseTo(1, 5)
  } finally {
    api.CloseModel(model)
    api.Dispose()
  }
})
