import { expect, test } from 'bun:test'
import * as THREE from 'three'
import { uvStretchDiagnostics } from './auto-uv'
import { compileGeometryScript } from './index'

const ARCH = `const s = new T.Shape()
  s.moveTo(-1, 0); s.lineTo(1, 0); s.lineTo(1, 2.4)
  s.quadraticCurveTo(1, 3.8, 0, 4.4); s.quadraticCurveTo(-1, 3.8, -1, 2.4)
  const g = new T.ShapeGeometry(s, 12)`

const glass = (uv: string) => `export function build({ THREE: T }) {
  ${ARCH}
  const p = g.getAttribute('position'), uv = g.getAttribute('uv')
  for (let i = 0; i < p.count; i++) uv.setXY(i, ${uv})
  const m = new T.MeshStandardMaterial(); m.name = 'slot_stained_glass'
  const mesh = new T.Mesh(g, m); mesh.name = 'west_window'
  return new T.Group().add(mesh)
}`

const stretch = async (code: string) =>
  (await compileGeometryScript({ code, lodPolicy: 'preserve_thin' })).diagnostics!.filter(
    ({ code }) => code === 'uv_stretch',
  )

test('a square texture squashed on a 1:2.2 pointed arch is told, with its slot, ratio and fix', async () => {
  const found = await stretch(glass('(p.getX(i) + 1) / 2, p.getY(i) / 4.4'))
  expect(found).toHaveLength(1)
  expect(found[0]).toMatchObject({
    severity: 'warning',
    meshName: 'west_window',
    slot: 'stained_glass',
    ratio: 2.2,
    maxAnisotropy: 2.2,
    message: expect.stringContaining('world-scale metric UVs matching the face aspect ratio'),
  })
})

test('metric UVs, at any tile size, and synthesized ones are clean', async () => {
  expect(await stretch(glass('p.getX(i), p.getY(i)'))).toEqual([])
  expect(await stretch(glass('p.getX(i) / 0.3, p.getY(i) / 0.3'))).toEqual([])
  const bare = glass('p.getX(i), p.getY(i)').replace(
    'const m =',
    "g.deleteAttribute('uv'); const m =",
  )
  expect(await stretch(bare)).toEqual([])
})

const plane = (width: number, height: number, name = 'slot_a') => {
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width, height),
    new THREE.MeshStandardMaterial({ name }),
  )
  return mesh
}
const read = (...meshes: THREE.Object3D[]) => {
  const root = new THREE.Group().add(...meshes)
  root.updateWorldMatrix(true, true)
  return uvStretchDiagnostics(root)
}

test('scale counts, small areas, exact 2:1, helpers and collapsed UVs do not', () => {
  const scaled = plane(1, 1)
  scaled.scale.set(1, 3, 1)
  expect(read(scaled)[0]?.ratio).toBe(3)
  const copies = new THREE.InstancedMesh(scaled.geometry, scaled.material, 4)
  for (let i = 0; i < 4; i++) copies.setMatrixAt(i, new THREE.Matrix4().makeScale(0.2, 1, 1))
  expect(read(copies)[0]).toMatchObject({ ratio: 5, areaM2: 0.8 })
  const helper = plane(1, 5)
  helper.name = 'collider'
  const collapsed = plane(1, 5)
  collapsed.geometry.getAttribute('uv').array.fill(0)
  expect(read(plane(0.1, 2), plane(1, 2), helper, collapsed)).toEqual([])
})

test('a stretched share under 15% is left alone, and one slot is told once', () => {
  expect(read(new THREE.Mesh(new THREE.SphereGeometry(2, 32, 16)))).toEqual([])
  const found = read(plane(1, 4), plane(1, 6), plane(2, 2))
  expect(found).toHaveLength(1)
  expect(found[0]).toMatchObject({ meshes: 2, ratio: 6 })
  const box = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 0.2), new THREE.MeshStandardMaterial())
  expect(read(box)).toEqual([]) // its edges are 9% of the area
})

test("a texture mapped at its own picture's proportions, and a gradient strip, are clean", () => {
  const textured = (mesh: THREE.Mesh, width: number, height: number) => {
    const map = new THREE.DataTexture(new Uint8Array(width * height * 4), width, height)
    ;(mesh.material as THREE.MeshStandardMaterial).map = map
    return mesh
  }
  expect(read(textured(plane(1, 3), 4, 12))).toEqual([])
  expect(read(textured(plane(2, 2), 1, 64))).toEqual([])
  expect(read(textured(plane(1, 3), 8, 8))[0]?.ratio).toBe(3)
})
