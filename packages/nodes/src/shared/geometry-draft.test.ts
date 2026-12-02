import { expect, test } from 'bun:test'
import { BackSide, BoxGeometry, DoubleSide, Group } from 'three'
import { finishGeometryDraft, GeometryMesh, standardMaterial } from './geometry-draft'

function buildSingleMeshHash(configure: (mesh: GeometryMesh, root: Group) => void) {
  const root = new Group()
  const geometry = new BoxGeometry(1, 1, 1)
  const material = standardMaterial({ color: '#cccccc' })
  const mesh = new GeometryMesh(geometry, material)
  root.add(mesh)
  configure(mesh, root)
  return finishGeometryDraft(root, {
    node: { type: 'test' },
    detail: 'high',
    deps: {},
    depsVersion: '1',
  })
}

test('finishGeometryDraft hashes visibility, side, pickRanges, and precomputes bufferHash', () => {
  const base = buildSingleMeshHash(() => {})
  expect(base.parts[0]!.bufferHash).toBeString()
  expect(base.parts[0]!.bufferHash!.length).toBeGreaterThan(0)

  const hiddenPart = buildSingleMeshHash((mesh) => {
    mesh.visible = false
  })
  const hiddenGroup = buildSingleMeshHash((_mesh, root) => {
    root.visible = false
  })
  const doubleSided = buildSingleMeshHash((mesh) => {
    mesh.material.side = DoubleSide
  })
  const backSided = buildSingleMeshHash((mesh) => {
    mesh.material.side = BackSide
  })
  const withPickRanges = buildSingleMeshHash((mesh) => {
    mesh.geometry.userData.blockFaces = [{ faceId: 'f-top', start: 0, count: 6 }]
  })

  expect(hiddenPart.geometryHash).not.toBe(base.geometryHash)
  expect(hiddenGroup.geometryHash).not.toBe(base.geometryHash)
  expect(doubleSided.geometryHash).not.toBe(base.geometryHash)
  expect(backSided.geometryHash).not.toBe(base.geometryHash)
  expect(backSided.parts[0]!.side).toBe('back')
  expect(withPickRanges.geometryHash).not.toBe(base.geometryHash)
})
