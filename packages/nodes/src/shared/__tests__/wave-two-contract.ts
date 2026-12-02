import { expect } from 'bun:test'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  type PlainGeometryResult,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { disposeObject3DResources, plainGeometryToObject3D } from '@pascal-app/viewer'
import { Matrix4, Mesh, Vector3 } from 'three'

export function measurePlain(result: PlainGeometryResult) {
  let vertices = 0,
    drawVertices = 0,
    area = 0
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3()
  for (const part of result.parts.filter((part) => part.visible !== false)) {
    vertices += part.positions.length / 3
    drawVertices += part.indices?.length ?? part.positions.length / 3
    const matrix = new Matrix4().fromArray(part.localMatrix ?? new Matrix4().elements)
    for (let i = 0; i < (part.indices?.length ?? part.positions.length / 3); i += 3) {
      a.fromArray(part.positions, (part.indices?.[i] ?? i) * 3).applyMatrix4(matrix)
      b.fromArray(part.positions, (part.indices?.[i + 1] ?? i + 1) * 3).applyMatrix4(matrix)
      c.fromArray(part.positions, (part.indices?.[i + 2] ?? i + 2) * 3).applyMatrix4(matrix)
      area += b.sub(a).cross(c.sub(a)).length() / 2
    }
  }
  return { vertices, drawVertices, area, bounds: result.bounds }
}
export function expectWaveTwoContract(result: PlainGeometryResult) {
  validateGeometryResult(result)
  const clone = cloneGeometryResult(result)
  expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(result)
  const first = plainGeometryToObject3D(result, 'first'),
    second = plainGeometryToObject3D(result, 'second')
  const meshes: Mesh[] = [],
    copies: Mesh[] = []
  first.traverse((o) => {
    if (o instanceof Mesh) meshes.push(o)
  })
  second.traverse((o) => {
    if (o instanceof Mesh) copies.push(o)
  })
  for (const [i, mesh] of meshes.entries()) {
    expect(mesh.geometry).toBe(copies[i]!.geometry)
    expect(mesh.userData.nodeId).toBe('first')
    expect(copies[i]!.userData.nodeId).toBe('second')
    expect(mesh.userData.partId).toBe(copies[i]!.userData.partId)
    expect(mesh.userData.slotId).toBe(copies[i]!.userData.slotId)
    expect(mesh.userData.ifcRole).toBe(result.parts[i]!.ifcRole)
  }
  disposeObject3DResources(first)
  if (copies.length > 0)
    expect(copies[0]!.geometry.getAttribute('position').count).toBeGreaterThan(0)
  disposeObject3DResources(second)
}
