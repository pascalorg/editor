import { expect, test } from 'bun:test'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  type PlainGeometryResult,
} from '@pascal-app/core/geometry'
import {
  Euler,
  type Intersection,
  type Material,
  Matrix4,
  type Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  Quaternion,
  Vector3,
} from 'three'
import { disposeObject3DResources } from './dispose-object3d'
import { materialForGeometrySlot, plainGeometryToObject3D } from './plain-geometry'
import { surfaceHitOrder } from './surface-depth'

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

test('a slot nobody painted takes the light of the sky, as painted ones do', () => {
  for (const [textures, surfaceRole] of [
    [true, 'wall'],
    [true, 'roof'],
    [false, 'wall'],
  ] as const) {
    const material = materialForGeometrySlot(
      { slotId: 'side', surfaceRole, shader: 'default' },
      'front',
      {
        shading: 'rendered',
        textures,
      },
    )
    // The sky is an environment, which only standard materials read.
    expect(material).toMatchObject({ isMeshStandardNodeMaterial: true, metalness: 0 })
  }
})

test('a finish can win against its substrate without biasing a shared material or changing geometry', () => {
  const result = triangle()
  const base = plainGeometryToObject3D(result, 'base').children[0] as Mesh
  result.materialSlots[0]!.variant = 'surface-finish'
  const top = plainGeometryToObject3D(result, 'top').children[0] as Mesh
  const repeat = plainGeometryToObject3D(result, 'repeat').children[0] as Mesh
  expect(top.material).not.toBe(base.material)
  expect(top.geometry).toBe(base.geometry)
  expect(top.material).toBe(repeat.material)
  if (Array.isArray(top.material) || Array.isArray(base.material)) throw Error()
  expect(top.material.polygonOffset).toBe(true)
  expect(top.material.polygonOffsetUnits).toBeLessThan(0)
  expect(top.material.polygonOffsetFactor).toBe(0)
  expect(base.material.polygonOffset).toBe(false)
  for (const m of [base, top, repeat]) disposeObject3DResources(m)
})

test('the visible finish wins coplanar hits only and uses the current camera depth convention', () => {
  const result = triangle()
  const base = plainGeometryToObject3D(result, 'base').children[0] as Mesh
  result.materialSlots[0]!.variant = 'surface-finish'
  const top = plainGeometryToObject3D(result, 'top').children[0] as Mesh
  const a = { object: base, distance: 20 } as Intersection
  const b = { object: top, distance: 20.000002 } as Intersection
  expect([a, b].sort(surfaceHitOrder)).toEqual([b, a])
  expect(b.distance).toBe(20.000002)
  a.distance -= 0.001
  expect([b, a].sort(surfaceHitOrder)).toEqual([a, b])
  const mat = top.material as Material
  for (const [reversedDepthBuffer, camera, units] of [
    [true, new PerspectiveCamera(), -48],
    [true, new OrthographicCamera(), -8],
    [false, new PerspectiveCamera(), -2],
  ] as const) {
    top.onBeforeRender(
      { reversedDepthBuffer } as never,
      {} as never,
      camera,
      top.geometry,
      mat,
      null as never,
    )
    expect(mat.polygonOffsetUnits).toBe(units)
  }
  for (const m of [base, top]) disposeObject3DResources(m)
})

test('node paint finish priority never leaks to another face using the same colour', () => {
  const result = triangle()
  const slot = result.materialSlots[0]!
  const paint = (variant?: string) => {
    slot.variant = variant
    slot.materialRef = '#aabbcc'
    return (plainGeometryToObject3D(result, 'tile').children[0] as Mesh).material as Material
  }
  const base = paint()
  const top = paint('surface-finish')
  const inlay = paint('surface-inlay')
  expect(base.polygonOffset).toBe(false)
  expect(top.polygonOffsetUnits).toBe(-2)
  expect(inlay.polygonOffsetUnits).toBe(-4)
  expect(paint('surface-inlay')).toBe(inlay)
  expect(paint()).toBe(base)
})

test('inspection finishes keep depth priority when textures are off and mipmap their textured version', () => {
  const slot = {
    slotId: 'test',
    variant: 'inspection-tile',
    default: { color: '#cccccc', metalness: 0, roughness: 0.8 },
  }
  const lit = materialForGeometrySlot(slot)
  const plain = materialForGeometrySlot(slot, 'front', { textures: false })
  expect(lit).not.toBe(plain)
  expect(plain.polygonOffsetUnits).toBe(-4)
  expect(lit.polygonOffsetUnits).toBe(-4)
  expect('map' in plain && plain.map).toBeNull()
  if (!('map' in lit) || !lit.map) throw new Error('Missing pattern')
  expect(lit.map).toMatchObject({ generateMipmaps: true, anisotropy: 4 })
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
