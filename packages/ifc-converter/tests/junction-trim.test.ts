import { beforeAll, describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AnyNode } from '@pascal-app/core'
import * as WebIFC from 'web-ifc'
import { buildIfcExport, type IfcExportInput } from '../src/export'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const api = new WebIFC.IfcAPI()

beforeAll(async () => {
  api.SetWasmPath(wasmPath, true)
  await api.Init()
})

type Bounds = { min: [number, number, number]; max: [number, number, number] }

/**
 * A 4 x 3 m L of two 100 mm walls on the ground storey, and a 200 mm plate on
 * the storey above covering both. The plate's top is the upper storey datum, so
 * its underside sits 200 mm below the ground storey's top plane — the exact
 * situation that makes an attached wall 200 mm shorter than the storey.
 */
function cornerScene(): Record<string, AnyNode> {
  const nodes: Record<string, AnyNode> = {
    level_l0: {
      id: 'level_l0',
      object: 'node',
      type: 'level',
      name: 'l0',
      level: 0,
      height: 2.9,
      parentId: null,
      children: ['wall_a', 'wall_b'],
      visible: true,
      metadata: {},
    } as unknown as AnyNode,
    level_l1: {
      id: 'level_l1',
      object: 'node',
      type: 'level',
      name: 'l1',
      level: 1,
      height: 2.9,
      parentId: null,
      children: ['slab_above'],
      visible: true,
      metadata: {},
    } as unknown as AnyNode,
    wall_a: {
      id: 'wall_a',
      object: 'node',
      type: 'wall',
      name: 'wall_a',
      parentId: 'level_l0',
      start: [0, 0],
      end: [4, 0],
      thickness: 0.1,
      height: 2.9,
      children: [],
      visible: true,
      metadata: {},
    } as unknown as AnyNode,
    wall_b: {
      id: 'wall_b',
      object: 'node',
      type: 'wall',
      name: 'wall_b',
      parentId: 'level_l0',
      start: [4, 0],
      end: [4, 3],
      thickness: 0.1,
      height: 2.9,
      children: [],
      visible: true,
      metadata: {},
    } as unknown as AnyNode,
    slab_above: {
      id: 'slab_above',
      object: 'node',
      type: 'slab',
      name: 'plate',
      parentId: 'level_l1',
      polygon: [
        [-1, -1],
        [5, -1],
        [5, 4],
        [-1, 4],
      ],
      holes: [],
      elevation: 0,
      thickness: 0.2,
      children: [],
      visible: true,
      metadata: {},
    } as unknown as AnyNode,
  }
  return nodes
}

/** World-space bounding box of an IFC element as web-ifc tessellates it (IFC Z-up). */
function boundsOf(modelID: number, expressID: number): Bounds {
  const min: [number, number, number] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ]
  const max: [number, number, number] = [
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]
  const flat = api.GetFlatMesh(modelID, expressID)
  for (let g = 0; g < flat.geometries.size(); g++) {
    const placed = flat.geometries.get(g)
    const m = placed.flatTransformation
    const geometry = api.GetGeometry(modelID, placed.geometryExpressID)
    const data = api.GetVertexArray(geometry.GetVertexData(), geometry.GetVertexDataSize())
    for (let v = 0; v + 5 < data.length; v += 6) {
      const [x, y, z] = [data[v]!, data[v + 1]!, data[v + 2]!]
      // web-ifc meshes are Y-up (X, Z, −Y); map back to IFC (X, Y, Z).
      const world = [
        m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
        -(m[2]! * x + m[6]! * y + m[10]! * z + m[14]!),
        m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
      ]
      for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i]!, world[i]!)
        max[i] = Math.max(max[i]!, world[i]!)
      }
    }
  }
  return { min, max }
}

function wallsByName(ifc: string): Map<string, Bounds> {
  const modelID = api.OpenModel(new TextEncoder().encode(ifc))
  try {
    const out = new Map<string, Bounds>()
    const ids = api.GetLineIDsWithType(modelID, WebIFC.IFCWALL)
    for (let i = 0; i < ids.size(); i++) {
      const id = ids.get(i)
      const name = api.GetLine(modelID, id).Name?.value ?? `#${id}`
      out.set(name, boundsOf(modelID, id))
    }
    return out
  } finally {
    api.CloseModel(modelID)
  }
}

function exportScene(options: Partial<IfcExportInput> = {}) {
  return buildIfcExport({
    nodes: cornerScene(),
    projectName: 'wall-extent',
    timestamp: new Date(Date.UTC(2026, 0, 1)),
    ...options,
  })
}

describe('wall ends at a junction', () => {
  test('the default miters the end at the adjoining face: 50 mm short of the axis end', () => {
    const { ifc, summary } = exportScene()
    expect(summary.settings.junctionTrim).toBe('miter')
    const wall = wallsByName(ifc).get('wall_a')!
    // Axis 0..4 m; the adjoining 100 mm wall is centred on x = 4, so the end
    // lies at 3.95 or 4.05 depending on which side of the miter this face takes.
    expect(wall.min[0]).toBeCloseTo(0, 3)
    expect(Math.min(Math.abs(wall.max[0] - 3.95), Math.abs(wall.max[0] - 4.05))).toBeLessThan(0.001)
  })

  test("junctionTrim: 'none' keeps the full authored footprint: 4.000 m", () => {
    const { ifc, summary } = exportScene({ junctionTrim: 'none' })
    expect(summary.settings.junctionTrim).toBe('none')
    const wall = wallsByName(ifc).get('wall_a')!
    expect(wall.min[0]).toBeCloseTo(0, 3)
    expect(wall.max[0] - wall.min[0]).toBeCloseTo(4, 3)
  })
})
