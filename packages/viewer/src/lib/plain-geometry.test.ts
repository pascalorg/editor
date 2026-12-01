import { expect, test } from 'bun:test'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  type PlainGeometryResult,
} from '@pascal-app/core/geometry'
import type { Mesh } from 'three'
import { disposeObject3DResources } from './dispose-object3d'
import { plainGeometryToObject3D } from './plain-geometry'

function triangle(): PlainGeometryResult {
  return {
    detail: 'high',
    depsVersion: '1',
    geometryHash: 'triangle',
    bounds: [0, 0, 0, 1, 1, 0],
    materialSlots: [
      { slotId: 'front', default: { color: '#ff0000', roughness: 0.5, metalness: 0 } },
    ],
    parts: [
      {
        partId: 'panel',
        materialSlot: 'front',
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        bounds: [0, 0, 0, 1, 1, 0],
        castShadow: true,
        receiveShadow: false,
        side: 'double',
        pickRanges: [{ start: 0, count: 3, subId: 'face' }],
      },
    ],
  }
}

test('buffers are owned by the adapter and released only after their last source', () => {
  const result = triangle()
  const first = plainGeometryToObject3D(result, 'first').children[0] as Mesh
  const second = plainGeometryToObject3D(cloneGeometryResult(result), 'second').children[0] as Mesh
  expect(first.geometry).toBe(second.geometry)
  expect(first.material).toBe(second.material)
  expect(first.userData.pickRanges).toEqual([{ start: 0, count: 3, subId: 'face' }])
  expect(first.castShadow).toBe(true)
  expect(first.receiveShadow).toBe(false)
  structuredClone(result, { transfer: collectGeometryTransferables(result) })
  expect(first.geometry.getAttribute('position').array.length).toBe(9)
  let disposals = 0
  first.geometry.addEventListener('dispose', () => disposals++)
  disposeObject3DResources(first)
  expect(disposals).toBe(0)
  disposeObject3DResources(second)
  expect(disposals).toBe(1)
})

test('painting a slot changes appearance while reusing shape buffers', () => {
  const result = triangle()
  const first = plainGeometryToObject3D(result).children[0] as Mesh
  const painted = cloneGeometryResult(result)
  painted.materialSlots = [{ ...painted.materialSlots[0]!, materialRef: '#0000ff' }]
  const second = plainGeometryToObject3D(painted).children[0] as Mesh
  expect(first.geometry).toBe(second.geometry)
  expect(first.material).not.toBe(second.material)
  expect(first.userData.partId).toBe(second.userData.partId)
  expect(first.userData.slotId).toBe(second.userData.slotId)
  disposeObject3DResources(first)
  disposeObject3DResources(second)
})
