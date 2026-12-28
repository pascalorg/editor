import { describe, expect, test } from 'bun:test'
import {
  BatchedMesh,
  Bone,
  Box3,
  BoxGeometry,
  DetachedBindMode,
  Float32BufferAttribute,
  Group,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  type Object3D,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
} from 'three'
import { worldBounds } from './world-bounds'

const material = new MeshBasicMaterial()
const box = new BoxGeometry(1, 1, 1)
const at = (x: number) => new Matrix4().makeTranslation(x, 0, 0)
const spanX = (object: Object3D) => {
  const { min, max } = worldBounds(object)
  return [min.x, max.x]
}
type Shelves = {
  mesh: BatchedMesh | InstancedMesh
  move(id: number, x: number): void
  remove(): void
  hide(id: number): void
  add(x: number): void
}

/** Four one metre shelves at 0, 2, 4 and 100. */
const makes: Record<string, () => Shelves> = {
  batch: () => {
    const mesh = new BatchedMesh(8, 200, 200, material)
    const shape = mesh.addGeometry(box)
    const add = (x: number) => void mesh.setMatrixAt(mesh.addInstance(shape), at(x))
    for (const x of [0, 2, 4, 100]) add(x)
    return {
      mesh,
      add,
      move: (id, x) => void mesh.setMatrixAt(id, at(x)),
      remove: () => void mesh.deleteInstance(3),
      hide: (id) => void mesh.setVisibleAt(id, false),
    }
  },
  instanced: () => {
    const mesh = new InstancedMesh(box, material, 8)
    const put = (id: number, matrix: Matrix4) => {
      mesh.setMatrixAt(id, matrix)
      mesh.instanceMatrix.needsUpdate = true
    }
    mesh.count = 0
    const add = (x: number) => put(mesh.count++, at(x))
    for (const x of [0, 2, 4, 100]) add(x)
    return {
      mesh,
      add,
      move: (id, x) => put(id, at(x)),
      remove: () => void mesh.count--,
      hide: (id) => put(id, new Matrix4().makeScale(0, 0, 0)),
    }
  },
}

describe.each(Object.keys(makes))('the box of a mesh of instances: %s', (kind) => {
  test.each([
    ['deleted', (s: Shelves) => s.remove(), [-0.5, 4.5]],
    ['moved', (s: Shelves) => s.move(3, 50), [-0.5, 50.5]],
    ['hidden', (s: Shelves) => s.hide(3), [-0.5, 4.5]],
    ['added farther out', (s: Shelves) => s.add(200), [-0.5, 200.5]],
  ] as const)('follows an instance that is %s', (_, change, after) => {
    const shelves = makes[kind]!()
    expect(spanX(shelves.mesh)).toEqual([-0.5, 100.5])
    change(shelves)
    expect(spanX(shelves.mesh)).toEqual([...after])
    // What three culls and picks by stays three's own.
    expect([shelves.mesh.boundingBox, shelves.mesh.boundingSphere]).toEqual([null, null])
  })

  test('is not read again while nothing changes, also where the mesh itself moves', () => {
    const { mesh } = makes[kind]!()
    let read = 0
    const getMatrixAt = mesh.getMatrixAt.bind(mesh)
    mesh.getMatrixAt = ((id: number, matrix: Matrix4) => {
      read++
      return getMatrixAt(id, matrix)
    }) as never
    expect(spanX(mesh)).toEqual([-0.5, 100.5])
    expect(read).toBe(4)
    mesh.position.x = 10
    mesh.updateMatrixWorld(true)
    expect(spanX(mesh)).toEqual([9.5, 110.5])
    expect(read).toBe(4)
  })
})

test('a batch follows changes between two renders, another shape and a new size', () => {
  const mesh = new BatchedMesh(4, 200, 200, material)
  const small = mesh.addGeometry(box)
  const wide = mesh.addGeometry(new BoxGeometry(6, 1, 1))
  const first = mesh.addInstance(small)
  const second = mesh.addInstance(small)
  mesh.setMatrixAt(second, at(10))
  expect(spanX(mesh)).toEqual([-0.5, 10.5])
  // The renderer lowers three's own flag. The change before it still counts.
  mesh.setVisibleAt(second, false)
  ;(mesh as unknown as { _visibilityChanged: boolean })._visibilityChanged = false
  expect(spanX(mesh)).toEqual([-0.5, 0.5])
  mesh.setGeometryIdAt(first, wide)
  expect(spanX(mesh)).toEqual([-3, 3])
  mesh.setGeometryAt(wide, new BoxGeometry(8, 1, 1))
  expect(spanX(mesh)).toEqual([-4, 4])
  // Deleted and used again in one go, which leaves as many instances as before.
  mesh.deleteInstance(first)
  mesh.setMatrixAt(mesh.addInstance(small), at(20))
  expect(spanX(mesh)).toEqual([19.5, 20.5])
  mesh.setInstanceCount(16)
  mesh.setMatrixAt(mesh.addInstance(small), at(30))
  expect(spanX(mesh)).toEqual([19.5, 30.5])
  mesh.deleteGeometry(small)
  expect(worldBounds(mesh).isEmpty()).toBe(true)
})

test('an instanced mesh follows another shape, a changed one and other matrices', () => {
  const mesh = new InstancedMesh(box, material, 1)
  expect(spanX(mesh)).toEqual([-0.5, 0.5])
  mesh.geometry = new BoxGeometry(6, 1, 1)
  expect(spanX(mesh)).toEqual([-3, 3])
  mesh.geometry.scale(2, 1, 1)
  expect(spanX(mesh)).toEqual([-6, 6])
  mesh.instanceMatrix = new InstancedMesh(box, material, 1).instanceMatrix
  mesh.setMatrixAt(0, at(5))
  expect(spanX(mesh)).toEqual([-1, 11])
})

test('a skinned mesh is measured as its bones stand now', () => {
  for (const detached of [false, true]) {
    const geometry = new BoxGeometry(1, 1, 1)
    const { count } = geometry.attributes.position!
    // The right half hangs on the second bone.
    const right = Array.from({ length: count }, (_, i) => geometry.attributes.position!.getX(i) > 0)
    geometry.setAttribute(
      'skinIndex',
      new Uint16BufferAttribute(
        right.flatMap((moved) => [moved ? 1 : 0, 0, 0, 0]),
        4,
      ),
    )
    geometry.setAttribute(
      'skinWeight',
      new Float32BufferAttribute(
        right.flatMap(() => [1, 0, 0, 0]),
        4,
      ),
    )
    const [root, arm] = [new Bone(), new Bone()]
    root.add(arm)
    const mesh = new SkinnedMesh(geometry, material)
    if (detached) mesh.bindMode = DetachedBindMode
    const figure = new Group()
    if (detached) figure.add(mesh)
    else figure.add(root, mesh)
    mesh.bind(new Skeleton([root, arm]))
    figure.updateMatrixWorld(true)
    expect(spanX(figure)).toEqual([-0.5, 0.5])
    arm.position.x = 3
    expect(spanX(figure)).toEqual([-0.5, 3.5])
    figure.position.x = 10
    figure.updateMatrixWorld(true)
    expect(spanX(figure)).toEqual([9.5, 13.5])
    mesh.computeBoundingBox()
    const exact = new Box3().copy(mesh.boundingBox!).applyMatrix4(mesh.matrixWorld)
    expect([exact.min.x, exact.max.x]).toEqual([9.5, 13.5])
  }
})
