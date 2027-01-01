import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  Float32BufferAttribute,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Plane,
  Vector3,
} from 'three'
import { mountedStaticParts } from './part-provider'
import { NodeBatchStore } from './store'

test('only drawn groups affect admission and UV replacement invalidates the entire split', () => {
  const geometry = new BoxGeometry()
  const paint = new MeshStandardMaterial()
  const glass = new MeshStandardMaterial({ transparent: true })
  const mesh = new Mesh(geometry, [paint, glass])
  geometry.userData.plainGroups = true
  geometry.clearGroups()
  geometry.addGroup(0, 6, 0)
  geometry.addGroup(6, 6, 1)
  geometry.setDrawRange(0, 6)
  geometry.setAttribute('tangent', new Float32BufferAttribute(new Float32Array(24 * 4).fill(1), 4))
  const parts = () => mountedStaticParts(mesh, 'window', false)
  try {
    const first = parts()[0]!
    expect(first.material).toBe(paint)
    expect(first.geometry.index!.count).toBe(6)
    expect(first.geometry.getAttribute('tangent').getW(0)).toBe(1)
    expect(parts()[0]!.geometry).toBe(first.geometry)
    let retired = 0
    first.geometry.addEventListener('dispose', () => retired++)
    const uv = geometry.getAttribute('uv').clone()
    uv.setX(0, 0.125)
    geometry.setAttribute('uv', uv)
    const second = parts()[0]!.geometry
    expect(second).not.toBe(first.geometry)
    expect(second.getAttribute('uv').getX(0)).toBe(0.125)
    expect(retired).toBe(1)
    uv.setX(0, 0.25)
    uv.needsUpdate = true
    expect(parts()[0]!.geometry.getAttribute('uv').getX(0)).toBe(0.25)
    geometry.setDrawRange(0, 12)
    expect(parts()).toHaveLength(0)
    glass.transparent = false
    expect(parts()).toHaveLength(2)
    geometry.addGroup(0, 3, 0)
    expect(parts()).toHaveLength(0)
  } finally {
    geometry.dispose()
    paint.dispose()
    glass.dispose()
  }
})

test('rigid plugin materials intern by appearance while dynamic, hooked and clipped meshes stay live', () => {
  const geometry = new BoxGeometry()
  const paint = new MeshStandardMaterial()
  const other = paint.clone()
  const mesh = new Mesh(geometry, paint)
  const parts = () => mountedStaticParts(mesh, 'example:fixture', true)
  try {
    const first = parts()[0]!.material
    mesh.material = other
    expect(parts()[0]!.material).toBe(first)
    other.color.set(0x224466)
    expect(parts()[0]!.material).not.toBe(first)
    mesh.userData.dynamicPart = true
    expect(parts()).toHaveLength(0)
    delete mesh.userData.dynamicPart
    other.clippingPlanes = [new Plane(new Vector3(1, 0, 0), 0)]
    expect(parts()).toHaveLength(0)
    other.clippingPlanes = null
    mesh.onBeforeRender = () => {}
    expect(parts()).toHaveLength(0)
  } finally {
    geometry.dispose()
    paint.dispose()
    other.dispose()
  }
})

test('material-major packing preserves the original face offsets through disjoint groups', () => {
  const root = new Group()
  const store = new NodeBatchStore(() => root)
  const geometry = new BoxGeometry().toNonIndexed()
  const material = new MeshStandardMaterial()
  const mesh = new Mesh(geometry, [material])
  const matrix = new Matrix4().makeScale(-1, 1, 1)
  geometry.userData.plainGroups = true
  geometry.clearGroups()
  geometry.addGroup(3, 3, 0)
  geometry.addGroup(15, 6, 0)
  try {
    const expected = [
      { start: 0, count: 3, sourceStart: 3 },
      { start: 3, count: 6, sourceStart: 15 },
    ]
    const entries = mountedStaticParts(mesh, 'door', false).map((part) => ({
      ...part,
      nodeId: 'door',
      levelId: 'level',
      mesh,
      matrixInLevel: matrix,
      castShadow: false,
      receiveShadow: false,
    }))
    expect(store.join([{ nodeId: 'door', levelId: 'level', entries }], 1)).toHaveLength(1)
    const batch = root.children[0]!
    expect(batch.userData.templateRanges).toMatchObject(expected)
    store.release('door')
    expect(batch.userData.templateRanges).toEqual([])
  } finally {
    store.disposeAll()
    geometry.dispose()
    material.dispose()
  }
})
