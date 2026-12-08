import { expect, test } from 'bun:test'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  type PlainGeometryResult,
} from '@pascal-app/core/geometry'
import { Euler, Matrix4, type Mesh, Quaternion, Vector3 } from 'three'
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

test('script instance matrices survive the adapter without expanding vertices', () => {
  const result = triangle()
  result.parts[0]!.instanceMatrices = new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1,
  ])
  result.bounds = [0, 0, 0, 11, 1, 0]
  const root = plainGeometryToObject3D(result, 'script')
  const mesh = root.children[0] as import('three').InstancedMesh
  expect(mesh.isInstancedMesh).toBe(true)
  expect(mesh.count).toBe(2)
  expect(mesh.geometry.getAttribute('position').count).toBe(3)
  expect(mesh.instanceMatrix.array[28]).toBe(10)
  expect(mesh.userData.nodeId).toBe('script')
  disposeObject3DResources(root)
})

test('mid-build throw releases already acquired geometry leases', () => {
  const good = triangle()
  const survivor = plainGeometryToObject3D(good, 'survivor').children[0] as Mesh
  const broken = cloneGeometryResult(good)
  broken.parts = [
    broken.parts[0]!,
    { ...broken.parts[0]!, partId: 'broken', materialSlot: 'missing-slot' },
  ]
  expect(() => plainGeometryToObject3D(broken, 'broken')).toThrow('Missing material slot')
  let disposals = 0
  survivor.geometry.addEventListener('dispose', () => disposals++)
  disposeObject3DResources(survivor)
  expect(disposals).toBe(1)
})

test('group transforms preserve negative scale and non-XYZ rotations without corruption', () => {
  const compose = (euler: Euler, scale: Vector3) =>
    new Matrix4().compose(new Vector3(1, 2, 3), new Quaternion().setFromEuler(euler), scale)
  const cases = {
    neg: [new Euler(0.2, 0.7, -0.4, 'XYZ'), new Vector3(1, -1, 1)],
    yxz: [new Euler(0.6, 0.9, 0.3, 'YXZ'), new Vector3(1, 1, 1)],
  } as const
  const result = triangle()
  result.groups = [{ id: 'root', name: 'root', matrix: new Matrix4().elements.slice() }]
  for (const [id, [euler, scale]] of Object.entries(cases)) {
    const matrix = compose(euler, scale).elements.slice()
    result.groups.push({
      id,
      parentId: 'root',
      name: id,
      matrix,
      rotation: [euler.x, euler.y, euler.z],
    })
  }
  result.parts[0]!.parentId = 'neg'
  const built = plainGeometryToObject3D(result, 'xform')
  built.updateMatrixWorld(true)
  for (const [id, [euler, scale]] of Object.entries(cases)) {
    const expected = compose(euler, scale).elements
    built.getObjectByName(id)!.matrix.elements.forEach((value, i) => {
      expect(value).toBeCloseTo(expected[i]!, 5)
    })
  }
  disposeObject3DResources(built)
})

test('transparent glass slots do not cast shadows even when the part requests castShadow', () => {
  const result = triangle()
  result.materialSlots = [{ slotId: 'glass', materialRef: 'library:preset-glass' }]
  result.parts[0]!.materialSlot = 'glass'
  result.parts[0]!.castShadow = true
  result.parts[0]!.receiveShadow = true
  const root = plainGeometryToObject3D(result, 'glass-shadow-test')
  const mesh = root.children[0] as Mesh
  expect(mesh.castShadow).toBe(false)
  expect(mesh.receiveShadow).toBe(true)
  disposeObject3DResources(root)
})
