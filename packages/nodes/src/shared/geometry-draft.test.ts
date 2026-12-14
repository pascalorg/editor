import { expect, test } from 'bun:test'
import { BackSide, BoxGeometry, DoubleSide, Group } from 'three'
import { finishGeometryDraft, GeometryMesh, standardMaterial } from './geometry-draft'

type Configure = (mesh: GeometryMesh, root: Group) => unknown
function draft(configure: Configure = () => {}) {
  const root = new Group()
  const mesh = new GeometryMesh(new BoxGeometry(1, 1, 1), standardMaterial({ color: '#cccccc' }))
  root.add(mesh)
  configure(mesh, root)
  const deps = { node: { type: 'test' }, detail: 'high' as const, deps: {}, depsVersion: '1' }
  return finishGeometryDraft(root, deps)
}
const backSide: Configure = (mesh) => Object.assign(mesh.material, { side: BackSide })
const blockFaces = [{ faceId: 'f-top', start: 0, count: 6 }]

test('a draft precomputes part buffer hashes and records the material side', () => {
  expect(draft().parts[0]!.bufferHash).toBeString()
  expect(draft(backSide).parts[0]!.side).toBe('back')
})

test.each<[string, Configure]>([
  ['a hidden part', (mesh) => Object.assign(mesh, { visible: false })],
  ['a hidden group', (_, root) => Object.assign(root, { visible: false })],
  ['a double side', (mesh) => Object.assign(mesh.material, { side: DoubleSide })],
  ['a back side', backSide],
  ['pick ranges', (mesh) => Object.assign(mesh.geometry.userData, { blockFaces })],
])('the geometry hash covers %s', (_, configure) => {
  expect(draft(configure).geometryHash).not.toBe(draft().geometryHash)
})
