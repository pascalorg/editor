import { beforeAll, describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AnyNode } from '@pascal-app/core'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const api = new WebIFC.IfcAPI()

beforeAll(async () => {
  api.SetWasmPath(wasmPath, true)
  await api.Init()
})

/**
 * One straight flight on the ground storey, rotated a quarter turn so it runs along x in world
 * space. That orientation is the case that used to arrive with no shape at all: the exported
 * IfcStair aggregate carried `$` as its representation, and its flight members carried no body
 * either, so nothing in the file could be tessellated.
 */
function stairScene(): Record<string, AnyNode> {
  return {
    level_l0: {
      id: 'level_l0',
      object: 'node',
      type: 'level',
      name: 'l0',
      level: 0,
      height: 3.0,
      parentId: null,
      children: ['stair_1'],
      visible: true,
      metadata: {},
    } as unknown as AnyNode,
    stair_1: {
      id: 'stair_1',
      object: 'node',
      type: 'stair',
      name: 'stair_1',
      parentId: 'level_l0',
      position: [2, 0, 1.5],
      rotation: 0,
      stairType: 'straight',
      fromLevelId: 'level_l0',
      toLevelId: null,
      width: 1.2,
      stepCount: 15,
      totalRise: 2.9,
      children: ['sseg_1'],
      visible: true,
      metadata: {},
    } as unknown as AnyNode,
    sseg_1: {
      id: 'sseg_1',
      object: 'node',
      type: 'stair-segment',
      name: 'sseg_1',
      parentId: 'stair_1',
      position: [0, 0, 0],
      rotation: Math.PI / 2,
      segmentType: 'stair',
      width: 1.2,
      length: 3.4,
      height: 2.9,
      stepCount: 15,
      children: [],
      visible: true,
      metadata: {},
    } as unknown as AnyNode,
  }
}

/** A closed 8-vertex box, enough for the exporter to tessellate a part. */
function box(x: number, y: number, z: number, w: number, d: number, h: number): number[] {
  // positions are x,y,z triples; 36 indices below reuse these 8 corners
  return [
    x,
    y,
    z,
    x + w,
    y,
    z,
    x + w,
    y + d,
    z,
    x,
    y + d,
    z,
    x,
    y,
    z + h,
    x + w,
    y,
    z + h,
    x + w,
    y + d,
    z + h,
    x,
    y + d,
    z + h,
  ]
}
const BOX_INDICES = [
  0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3, 7, 4,
  3, 4, 0,
]

/**
 * Pascal's renderer hands the exporter triangle sets per node; a stair dataset carries one for
 * the aggregate and one per flight/landing. The shapes here are deliberately trivial: what this
 * test pins is where the solid ends up, not what it looks like.
 */
function stairMeshes() {
  return new Map([
    ['stair_1', [{ positions: box(0, 0, 0, 1.2, 3.4, 1.45), indices: BOX_INDICES }]],
    ['sseg_1', [{ positions: box(0, 0, 0, 1.2, 3.4, 1.45), indices: BOX_INDICES, role: 'flight' }]],
  ])
}

function exportScene() {
  return buildIfcExport({
    nodes: stairScene(),
    meshes: stairMeshes(),
    projectName: 'stair-aggregate',
    timestamp: new Date(Date.UTC(2026, 0, 1)),
  })
}

function meshCount(modelID: number, expressID: number): number {
  const flat = api.GetFlatMesh(modelID, expressID)
  return flat.geometries.size()
}

describe('the exported IfcStair carries its shape', () => {
  test('the aggregate has geometry, so a rotated flight is not an empty element', () => {
    const { ifc } = exportScene()
    const modelID = api.OpenModel(new TextEncoder().encode(ifc))
    try {
      const stairs = api.GetLineIDsWithType(modelID, WebIFC.IFCSTAIR)
      expect(stairs.size()).toBe(1)
      // Before the fix this was 0: the aggregate had `$` as its representation and the
      // flight members carried no body of their own, so nothing could be tessellated.
      expect(meshCount(modelID, stairs.get(0))).toBeGreaterThan(0)
    } finally {
      api.CloseModel(modelID)
    }
  })

  test('the solid sits on the aggregate only: the flight stays a body-less member', () => {
    const { ifc } = exportScene()
    const modelID = api.OpenModel(new TextEncoder().encode(ifc))
    try {
      const flights = api.GetLineIDsWithType(modelID, WebIFC.IFCSTAIRFLIGHT)
      expect(flights.size()).toBeGreaterThan(0)
      for (let i = 0; i < flights.size(); i++) {
        // A body on the flight as well would put the same solid in the file twice.
        expect(meshCount(modelID, flights.get(i))).toBe(0)
      }
    } finally {
      api.CloseModel(modelID)
    }
  })

  test('the flight is still aggregated under the stair, and named', () => {
    const { ifc } = exportScene()
    const modelID = api.OpenModel(new TextEncoder().encode(ifc))
    try {
      const stairs = api.GetLineIDsWithType(modelID, WebIFC.IFCSTAIR)
      const stairId = stairs.get(0)
      const line = api.GetLine(modelID, stairId)
      expect(line.Name?.value ?? '').not.toBe('')
      const rels = api.GetLineIDsWithType(modelID, WebIFC.IFCRELAGGREGATES)
      let aggregated = false
      for (let i = 0; i < rels.size(); i++) {
        const rel = api.GetLine(modelID, rels.get(i))
        const parts = rel.RelatedObjects ?? []
        if (parts.some((p: { value: number }) => p.value === stairId)) continue
        if ((rel.RelatingObject?.value ?? -1) === stairId && parts.length > 0) aggregated = true
      }
      expect(aggregated).toBe(true)
    } finally {
      api.CloseModel(modelID)
    }
  })
})
