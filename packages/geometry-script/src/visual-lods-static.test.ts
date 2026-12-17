import { expect, test } from 'bun:test'
import {
  Box3,
  Group,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PlaneGeometry,
  Uint8BufferAttribute,
} from 'three'
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js'
import { compileGeometryScript } from './compile'
import { encodeVisualLods, makeVisualCandidates } from './visual-lods'

const codec = {
  encode: async (root: Object3D) => {
    const bytes = await new GLTFExporter().parseAsync(root, { binary: true })
    if (!(bytes instanceof ArrayBuffer)) throw new Error('Expected GLB')
    return bytes
  },
  hash: async (bytes: ArrayBuffer) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
}

async function staticFixture() {
  // The compiler supplies GLTFExporter's FileReader in a headless runtime.
  return compileGeometryScript({
    code: `export function build({THREE:T}) {
      const m = new T.MeshStandardMaterial(); m.name='slot_shell'
      return new T.Mesh(new T.SphereGeometry(1,96,64),m)
    }`,
  })
}

test('fallback retries frozen script geometry after export failure and retains rejection costs', async () => {
  const { glb } = await staticFixture()
  const invalid = { root: new Group(), slots: [] }
  let calls = 0
  const result = await encodeVisualLods(
    glb,
    [invalid, null],
    async (root) => {
      calls++
      if (calls === 1) throw new Error('export failed')
      if (calls === 2) return glb
      return codec.encode(root)
    },
    codec.hash,
  )
  expect(result.rejections.map((r) => [r.reason, r.target])).toEqual([
    ['export', undefined],
    ['triangle', 0.27],
    ['byte', 0.27],
  ])
  expect(result.lods.lod1).toMatchObject({ kind: 'mesh', slotIds: ['shell'] })
  expect(result.lods.lod2.kind).toBe('cull')
  const failed = await encodeVisualLods(glb, [invalid, invalid], async () => glb, codec.hash)
  expect(failed.lods.lod1).toEqual({ kind: 'reuse', level: 0 })
  expect(failed.lods.lod2).toEqual({ kind: 'reuse', level: 1 })
  expect(failed.sidecars).toEqual({})
})

test('static primitives preserve both material groups, open edges, typed tuple seams and transforms', async () => {
  const geo = new PlaneGeometry(2, 2, 48, 48).toNonIndexed()
  const count = geo.attributes.position!.count
  const rgb = new Uint8Array(count * 3)
  for (let i = 0; i < count; i++) rgb[i * 3] = i < count / 2 ? 18 : 19
  geo.setAttribute('color', new Uint8BufferAttribute(rgb, 3, true))
  geo.setAttribute('uv1', geo.attributes.uv!.clone())
  geo.addGroup(0, count / 2, 0)
  geo.addGroup(count / 2, count / 2, 1)
  const materials = ['top', 'bottom'].map((name) => {
    const m = new MeshStandardMaterial()
    m.name = `slot_${name}`
    return m
  })
  const mesh = new Mesh(geo, materials)
  mesh.position.set(3, 4, 5)
  mesh.updateMatrixWorld(true)
  const bounds = new Box3().setFromObject(mesh)
  const [mid] = await makeVisualCandidates([mesh], bounds, 0.27)
  expect(mid?.slots).toEqual(['top', 'bottom'])
  expect(mid?.root.children).toHaveLength(2)
  expect(new Box3().setFromObject(mid!.root)).toEqual(bounds)
  for (const [i, child] of mid!.root.children.entries()) {
    const simplified = (child as Mesh).geometry
    expect(simplified.index!.count).toBeLessThan(count * 0.175)
    const color = simplified.getAttribute('color')
    expect(color.normalized).toBe(true)
    expect(color.array).toBeInstanceOf(Uint8Array)
    const pos = simplified.getAttribute('position')
    const uv = simplified.getAttribute('uv1')
    const border = new Set<number>()
    for (let j = 0; j < pos.count; j++) {
      expect(color.array[3 * j]).toBe(18 + i)
      expect(uv.getX(j)).toBeCloseTo((1 + pos.getX(j)) / 2)
      if (pos.getY(j) === 0) border.add(pos.getX(j))
    }
    expect(border.size).toBe(49)
  }
  expect(geo.index).toBeNull()
  expect(geo.getAttribute('position').count).toBe(count)
})
