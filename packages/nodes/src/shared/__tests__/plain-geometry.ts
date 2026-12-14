import { expect } from 'bun:test'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  type PlainGeometryResult,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { disposeObject3DResources, plainGeometryToObject3D } from '@pascal-app/viewer'
import { Box3, type BufferGeometry, Group, Matrix4, Mesh, type Object3D, Vector3 } from 'three'

/** Visible-mesh triangle count, surface area and bounds of a three.js tree. */
export function measureTree(root: Object3D) {
  root.updateMatrixWorld(true)
  const bounds = new Box3()
  const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()]
  let triangles = 0,
    area = 0
  root.traverse((child) => {
    if (!(child instanceof Mesh) || !child.visible) return
    for (let p = child.parent; p; p = p.parent) if (!p.visible) return
    const pos = child.geometry.getAttribute('position')
    if (!pos) return
    const idx = child.geometry.getIndex()
    const count = idx ? idx.count : pos.count
    triangles += count / 3
    for (let i = 0; i < count; i += 3) {
      a.fromBufferAttribute(pos, idx ? idx.getX(i) : i).applyMatrix4(child.matrixWorld)
      b.fromBufferAttribute(pos, idx ? idx.getX(i + 1) : i + 1).applyMatrix4(child.matrixWorld)
      c.fromBufferAttribute(pos, idx ? idx.getX(i + 2) : i + 2).applyMatrix4(child.matrixWorld)
      bounds.expandByPoint(a).expandByPoint(b).expandByPoint(c)
      area += b.sub(a).cross(c.sub(a)).length() / 2
    }
  })
  return { bounds, triangles, area }
}

/** Vertex/draw counts, area and bounds of the visible plain parts. */
export function measurePlain(result: PlainGeometryResult) {
  let vertices = 0,
    drawVertices = 0,
    area = 0
  const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()]
  for (const part of result.parts.filter((part) => part.visible !== false)) {
    vertices += part.positions.length / 3
    const count = part.indices?.length ?? part.positions.length / 3
    drawVertices += count
    const matrix = new Matrix4().fromArray(part.localMatrix ?? new Matrix4().elements)
    for (let i = 0; i < count; i += 3) {
      a.fromArray(part.positions, (part.indices?.[i] ?? i) * 3).applyMatrix4(matrix)
      b.fromArray(part.positions, (part.indices?.[i + 1] ?? i + 1) * 3).applyMatrix4(matrix)
      c.fromArray(part.positions, (part.indices?.[i + 2] ?? i + 2) * 3).applyMatrix4(matrix)
      area += b.sub(a).cross(c.sub(a)).length() / 2
    }
  }
  return { vertices, drawVertices, area, bounds: result.bounds }
}

export const expectBounds = (actual: ArrayLike<number>, expected: readonly number[], digits = 5) =>
  expect(Array.from(actual)).toEqual(expected.map((v) => expect.closeTo(v, digits)))

export const meshesOf = (root: Object3D) => {
  const meshes: Mesh[] = []
  root.traverse((o) => {
    if (o instanceof Mesh) meshes.push(o)
  })
  return meshes
}

export function legacyGroup(...geometries: (BufferGeometry | null | undefined)[]): Group {
  const group = new Group()
  for (const geometry of geometries) if (geometry) group.add(new Mesh(geometry))
  return group
}

/** Worker seam: validates, survives a transferring structured clone, and rebuilds. */
export function expectTransferable(result: PlainGeometryResult) {
  validateGeometryResult(result)
  const copy = cloneGeometryResult(result)
  const moved = structuredClone(copy, { transfer: collectGeometryTransferables(copy) })
  validateGeometryResult(moved)
  expect(moved).toEqual(result)
}

/** Two instances share GPU buffers yet keep their own source identity; disposing one keeps the other. */
export function expectSharedInstances(result: PlainGeometryResult) {
  const first = plainGeometryToObject3D(result, 'first')
  const second = plainGeometryToObject3D(result, 'second')
  const [a, b] = [meshesOf(first), meshesOf(second)]
  expect(a.length).toBe(b.length)
  a.forEach((mesh, i) => {
    expect(mesh.geometry).toBe(b[i]!.geometry)
    expect([mesh.userData.nodeId, b[i]!.userData.nodeId]).toEqual(['first', 'second'])
    expect(mesh.userData.partId).toBe(b[i]!.userData.partId)
  })
  disposeObject3DResources(first)
  if (b[0]) expect(b[0].geometry.getAttribute('position').count).toBeGreaterThan(0)
  disposeObject3DResources(second)
}

/** Plain output draws the same triangles, area and bounds as the previous three.js geometry. */
export function expectParity(result: PlainGeometryResult, legacy: Object3D) {
  expectTransferable(result)
  const rebuilt = plainGeometryToObject3D(result, 'parity')
  const [got, want] = [measureTree(rebuilt), measureTree(legacy)]
  expect(got.triangles).toBe(want.triangles)
  expect(got.area).toBeCloseTo(want.area, 4)
  if (want.triangles > 0) {
    expect(got.bounds.min.distanceTo(want.bounds.min)).toBeLessThan(1e-4)
    expect(got.bounds.max.distanceTo(want.bounds.max)).toBeLessThan(1e-4)
  }
  disposeObject3DResources(rebuilt)
  disposeObject3DResources(legacy)
}
