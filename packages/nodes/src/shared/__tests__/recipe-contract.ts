import { expect } from 'bun:test'
import type { AnyNode } from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  type PlainGeometryBuilder,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { disposeObject3DResources, plainGeometryToObject3D } from '@pascal-app/viewer'
import { Matrix4, Mesh, Raycaster, Vector3 } from 'three'
import type { RecipeDependencies } from '../recipe-dependencies'

export function expectRecipeContract<N extends AnyNode>(
  builder: PlainGeometryBuilder<N, RecipeDependencies>,
  node: N,
  expected: { vertices: number; area: number; bounds: number[] },
) {
  const input = { node, detail: 'high' as const, deps: {}, depsVersion: 'fixture' }
  const result = builder(input)
  validateGeometryResult(result)
  let vertices = 0,
    area = 0
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3()
  for (const part of result.parts) {
    vertices += part.positions.length / 3
    const matrix = new Matrix4().fromArray(part.localMatrix ?? new Matrix4().elements)
    for (let i = 0; i < (part.indices?.length ?? part.positions.length / 3); i += 3) {
      a.fromArray(part.positions, (part.indices?.[i] ?? i) * 3).applyMatrix4(matrix)
      b.fromArray(part.positions, (part.indices?.[i + 1] ?? i + 1) * 3).applyMatrix4(matrix)
      c.fromArray(part.positions, (part.indices?.[i + 2] ?? i + 2) * 3).applyMatrix4(matrix)
      area += b.sub(a).cross(c.sub(a)).length() / 2
    }
  }
  expect(vertices).toBe(expected.vertices)
  expect(area).toBeCloseTo(expected.area, 6)
  result.bounds.forEach((value, i) => {
    expect(value).toBeCloseTo(expected.bounds[i]!, 6)
  })
  const clone = cloneGeometryResult(result)
  expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(result)
  const first = plainGeometryToObject3D(result, 'first')
  const second = plainGeometryToObject3D(
    builder({ ...input, node: { ...node, id: 'other' } }),
    'second',
  )
  first.updateMatrixWorld(true)
  const firstMeshes: Mesh[] = [],
    secondMeshes: Mesh[] = []
  first.traverse((object) => {
    if (object instanceof Mesh) firstMeshes.push(object)
  })
  second.traverse((object) => {
    if (object instanceof Mesh) secondMeshes.push(object)
  })
  expect(firstMeshes.length).toBe(result.parts.length)
  firstMeshes.forEach((mesh, i) => {
    const other = secondMeshes[i]!
    expect(mesh).not.toBe(other)
    expect(mesh.geometry).toBe(other.geometry)
    expect(mesh.material).toBe(other.material)
    expect(mesh.userData.nodeId).toBe('first')
    expect(other.userData.nodeId).toBe('second')
    expect(mesh.userData.partId).toBe(other.userData.partId)
    expect(mesh.userData.slotId).toBe(other.userData.slotId)
    expect(mesh.castShadow).toBe(other.castShadow)
    expect(mesh.receiveShadow).toBe(other.receiveShadow)
  })
  // A triangle hit still identifies the source element and part, even when its buffers are shared.
  let picked = false
  for (const mesh of firstMeshes) {
    const position = mesh.geometry.getAttribute('position'),
      index = mesh.geometry.index
    for (let i = 0; i < (index?.count ?? position.count); i += 3) {
      a.fromBufferAttribute(position, index?.getX(i) ?? i).applyMatrix4(mesh.matrixWorld)
      b.fromBufferAttribute(position, index?.getX(i + 1) ?? i + 1).applyMatrix4(mesh.matrixWorld)
      c.fromBufferAttribute(position, index?.getX(i + 2) ?? i + 2).applyMatrix4(mesh.matrixWorld)
      const normal = b.clone().sub(a).cross(c.clone().sub(a))
      if (normal.lengthSq() < 1e-12) continue
      normal.normalize()
      const origin = a.clone().add(b).add(c).divideScalar(3).addScaledVector(normal, 0.001)
      const hit = new Raycaster(origin, normal.negate()).intersectObject(mesh, false)[0]
      if (!hit) continue
      expect(hit.object.userData.nodeId).toBe('first')
      expect(hit.object.userData.partId).toBe(mesh.userData.partId)
      picked = true
      break
    }
    if (picked) break
  }
  expect(picked).toBe(true)
  disposeObject3DResources(first)
  // Releasing one instance must not invalidate its surviving sibling.
  expect(secondMeshes[0]!.geometry.getAttribute('position').count).toBeGreaterThan(0)
  disposeObject3DResources(second)
}
