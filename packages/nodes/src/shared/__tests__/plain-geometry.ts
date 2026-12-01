import { expect } from 'bun:test'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  type PlainGeometryResult,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { Box3, BufferAttribute, BufferGeometry, Matrix4, Mesh, type Object3D, Vector3 } from 'three'

function measure(root: Object3D) {
  root.updateMatrixWorld(true)
  let vertices = 0
  let area = 0
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3()
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return
    const positions = object.geometry.getAttribute('position')
    const indices = object.geometry.getIndex()
    vertices += positions.count
    for (let i = 0; i < (indices?.count ?? positions.count); i += 3) {
      a.fromBufferAttribute(positions, indices ? indices.getX(i) : i).applyMatrix4(
        object.matrixWorld,
      )
      b.fromBufferAttribute(positions, indices ? indices.getX(i + 1) : i + 1).applyMatrix4(
        object.matrixWorld,
      )
      c.fromBufferAttribute(positions, indices ? indices.getX(i + 2) : i + 2).applyMatrix4(
        object.matrixWorld,
      )
      area += b.sub(a).cross(c.sub(a)).length() / 2
    }
  })
  const box = new Box3().setFromObject(root, true)
  return {
    vertices,
    area,
    bounds: box.isEmpty() ? [0, 0, 0, 0, 0, 0] : [...box.min.toArray(), ...box.max.toArray()],
  }
}

export function expectPlainParity(result: PlainGeometryResult, legacy: Object3D) {
  validateGeometryResult(result)
  const expected = measure(legacy)
  let vertices = 0,
    area = 0
  for (const part of result.parts) {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(part.positions, 3))
    if (part.indices) geometry.setIndex(new BufferAttribute(part.indices, 1))
    const mesh = new Mesh(geometry)
    mesh.matrixAutoUpdate = false
    mesh.matrix.copy(part.localMatrix ? new Matrix4().fromArray(part.localMatrix) : new Matrix4())
    const measured = measure(mesh)
    vertices += measured.vertices
    area += measured.area
    geometry.dispose()
    mesh.material.dispose()
  }
  expect(vertices).toBe(expected.vertices)
  expect(area).toBeCloseTo(expected.area, 7)
  result.bounds.forEach((value, index) => {
    expect(value).toBeCloseTo(expected.bounds[index]!, 6)
  })
  const copied = cloneGeometryResult(result)
  const transferred = structuredClone(copied, { transfer: collectGeometryTransferables(copied) })
  validateGeometryResult(transferred)
  expect(transferred).toEqual(result)
  for (const part of copied.parts) expect(part.positions.byteLength).toBe(0)
  for (const part of result.parts) expect(part.positions.byteLength).toBeGreaterThan(0)
  legacy.traverse((object) => {
    if (!(object instanceof Mesh)) return
    object.geometry.dispose()
    for (const material of Array.isArray(object.material) ? object.material : [object.material])
      material.dispose()
  })
}
