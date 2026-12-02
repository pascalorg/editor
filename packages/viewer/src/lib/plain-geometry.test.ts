import { expect, test } from 'bun:test'
import type { SceneMaterialId } from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  type PlainGeometryResult,
} from '@pascal-app/core/geometry'
import {
  BackSide,
  DoubleSide,
  Euler,
  FrontSide,
  Matrix4,
  type Mesh,
  Quaternion,
  Vector3,
} from 'three'
import { disposeObject3DResources } from './dispose-object3d'
import {
  clearMaterialCache,
  getSolarPanelDefaultMaterial,
  resolveMaterialRef,
  SOLAR_PANEL_DEFAULT_REF,
} from './materials'
import { materialForGeometrySlot, plainGeometryToObject3D } from './plain-geometry'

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

test('WebGPU NodeMaterials never get forced DoubleSide and keep BackSide without cloning', () => {
  const matId = 'mat_back' as SceneMaterialId
  const sceneMaterials = {
    [matId]: {
      id: matId,
      name: 'Back',
      material: {
        preset: 'custom' as const,
        properties: { color: '#336699', side: 'back' as const },
      },
    },
  }
  const presetSlot = { slotId: 'body', defaultRef: 'library:metal-steel' }
  const resolvedPreset = resolveMaterialRef('library:metal-steel', undefined)
  const doubleOnNode = materialForGeometrySlot(presetSlot, 'double')
  expect(doubleOnNode).toBe(resolvedPreset!)
  expect(doubleOnNode.side).toBe(FrontSide)
  expect(doubleOnNode.side).not.toBe(DoubleSide)

  const backSlot = { slotId: 'back', materialRef: `scene:${matId}` }
  const resolvedBack = resolveMaterialRef(`scene:${matId}`, sceneMaterials)
  const keptBack = materialForGeometrySlot(backSlot, 'front', { materials: sceneMaterials })
  expect(keptBack).toBe(resolvedBack!)
  expect(keptBack.side).toBe(BackSide)
})

test('mutable slots produce uncached materials that dispose with their mesh', () => {
  const slot = {
    slotId: 'flame',
    shader: 'basic' as const,
    mutable: true,
    parameters: { color: '#ff8838', transparent: true, opacity: 0.6 },
  } as Parameters<typeof materialForGeometrySlot>[0]
  const first = materialForGeometrySlot(slot, 'double')
  const second = materialForGeometrySlot(slot, 'double')
  expect(first).not.toBe(second)
  expect(first.userData.__pascalCachedMaterial).toBeFalsy()
  first.opacity = 0.2
  expect(second.opacity).toBeCloseTo(0.6)
  first.dispose()
  second.dispose()
})

test('glazing surfaceRole stays transparent in clay mode', () => {
  const result = triangle()
  result.materialSlots = [
    { slotId: 'glass', surfaceRole: 'glazing', defaultRef: 'library:preset-glass' },
  ]
  result.parts[0]!.materialSlot = 'glass'
  result.parts[0]!.surfaceRole = 'glazing'
  const root = plainGeometryToObject3D(result, 'cab', { textures: false, colorPreset: 'clay' })
  const mesh = root.children[0] as Mesh
  expect(mesh.userData.surfaceRole).toBe('glazing')
  expect((mesh.material as import('three').Material).transparent).toBe(true)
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
  const negMatrix = new Matrix4().compose(
    new Vector3(1, 2, 3),
    new Quaternion().setFromEuler(new Euler(0.2, 0.7, -0.4, 'XYZ')),
    new Vector3(1, -1, 1),
  )
  const yxzEuler = new Euler(0.6, 0.9, 0.3, 'YXZ')
  const yxzMatrix = new Matrix4().compose(
    new Vector3(0, 1, 0),
    new Quaternion().setFromEuler(yxzEuler),
    new Vector3(1, 1, 1),
  )
  const result = triangle()
  result.groups = [
    {
      id: 'root',
      name: 'root',
      matrix: new Matrix4().elements.slice(),
    },
    {
      id: 'neg',
      parentId: 'root',
      name: 'neg',
      matrix: negMatrix.elements.slice(),
      rotation: [0.2, 0.7, -0.4],
    },
    {
      id: 'yxz',
      parentId: 'root',
      name: 'yxz',
      matrix: yxzMatrix.elements.slice(),
      rotation: [yxzEuler.x, yxzEuler.y, yxzEuler.z],
    },
  ]
  result.parts[0]!.parentId = 'neg'
  const built = plainGeometryToObject3D(result, 'xform')
  built.updateMatrixWorld(true)
  const negGroup = built.getObjectByName('neg')!
  const yxzGroup = built.getObjectByName('yxz')!
  negGroup.matrix.elements.forEach((value, i) => {
    expect(value).toBeCloseTo(negMatrix.elements[i]!, 5)
  })
  yxzGroup.matrix.elements.forEach((value, i) => {
    expect(value).toBeCloseTo(yxzMatrix.elements[i]!, 5)
  })
  disposeObject3DResources(built)
})

test('solar-panel default material resolves from the cached viewer material library and refreshes on cache clear', () => {
  const slot = {
    slotId: 'panel',
    defaultRef: SOLAR_PANEL_DEFAULT_REF,
    default: { color: '#0c0c1f', metalness: 0.35, roughness: 0.22 },
  }
  const first = materialForGeometrySlot(slot, 'front', { textures: true, shading: 'rendered' })
  const second = materialForGeometrySlot(slot, 'front', { textures: false, shading: 'rendered' })
  expect(first).toBe(second)
  expect(first).toBe(getSolarPanelDefaultMaterial('rendered'))
  expect(first.userData.__pascalCachedMaterial).toBe(true)

  clearMaterialCache()
  const refreshed = materialForGeometrySlot(slot, 'front', { textures: true, shading: 'rendered' })
  expect(refreshed).not.toBe(first)
  expect(refreshed).toBe(getSolarPanelDefaultMaterial('rendered'))
})
