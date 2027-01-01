import { expect, test } from 'bun:test'
import { Box3, type InstancedMesh, type Object3D, Raycaster, Vector3 } from 'three'
import { compileGeometryScript } from './compile'
import { compileDeferredLods } from './deferred-lods'
import { expectSightlines, frontRay, type TieredBuild, tierScene } from './visual-lod.testkit'

/** The tiers made afterwards from the LOD0's bytes, beside those of a compile without a budget. */
async function deferred(build: string) {
  const code = `import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
  export function build({ THREE: T, lib }) {
    const m = new T.MeshStandardMaterial({ name: 'slot_body' })
    ${build}
  }`
  const quick = await compileGeometryScript({ code, deferLod: true })
  const whole = await compileGeometryScript({ code })
  expect(quick.lodDeferred).toBe(true)
  expect(quick.sha256).toBe(whole.sha256)
  const { lods, sidecars, lodDeferred } = (await compileDeferredLods(quick.glb))!
  expect(lodDeferred).toBeUndefined()
  expect(lods.lod0).toEqual(whole.manifest.lods!.lod0)
  const later: TieredBuild = { glb: quick.glb, sidecars, manifest: { lods } }
  return { later, lods, whole: whole.manifest.lods! }
}

/** The UV and normal drawn off the middle of each side. */
function shaded(scene: Object3D) {
  const box = new Box3().setFromObject(scene)
  const aside = box.getSize(new Vector3()).multiply(new Vector3(0.17, 0.11, 0.07))
  const from = box.getCenter(new Vector3()).add(aside)
  return [0, 1, 2].flatMap((axis) =>
    [1, -1].map((sign) => {
      const out = new Vector3().setComponent(axis, sign)
      const ray = new Raycaster(from.clone().addScaledVector(out, 20), out.clone().negate())
      const { uv, normal } = ray.intersectObject(scene, true)[0]!
      return { uv: uv!, normal: normal!.clone().normalize() }
    }),
  )
}

test.each([
  [
    'authored UVs',
    `const g = new T.BoxGeometry(2, 1, 1, 24, 24, 24), { uv } = g.attributes
    for (let i = 0; i < uv.count; i++) uv.setXY(i, 3 - uv.getX(i) * 4, uv.getY(i) * 2)
    return new T.Mesh(g, m)`,
  ],
  ['finely rounded edges', 'return new T.Mesh(new RoundedBoxGeometry(2, 1, 1, 24, 0.1), m)'],
  [
    'sides shaded like a cushion',
    `const g = new T.BoxGeometry(1, 1, 1, 24, 24, 24), { position: p, normal: n } = g.attributes
    for (let i = 0; i < n.count; i++)
      n.setXYZ(i, n.getX(i) + p.getX(i) / 3, n.getY(i) + p.getY(i) / 3, n.getZ(i) + p.getZ(i) / 3)
    g.normalizeNormals()
    return new T.Mesh(g, m)`,
  ],
  [
    'an origin far from its shape',
    `const mesh = new T.Mesh(new T.BoxGeometry(1, 1, 1, 24, 24, 24).translate(8, 0, 0), m)
    mesh.position.set(7, 3, -4)
    return mesh`,
  ],
])('a box with %s keeps its place, UVs and normals in the deferred tiers', async (_, build) => {
  const { later, lods, whole } = await deferred(build)
  expect(lods.lod1.kind).toBe('mesh')
  expect(lods.lod2.kind).toBe(whole.lod2.kind)
  const base = await tierScene(later, 'lod0')
  const { min, max } = new Box3().setFromObject(base)
  for (const tier of ['lod1', 'lod2'] as const) {
    const scene = await tierScene(later, tier)
    const box = new Box3().setFromObject(scene)
    expect(box.min.distanceTo(min) + box.max.distanceTo(max), tier).toBeLessThan(0.01)
    const authored = shaded(base)
    for (const [i, { uv, normal }] of shaded(scene).entries()) {
      expect(uv.distanceTo(authored[i]!.uv), `${tier} side ${i}`).toBeLessThan(0.02)
      expect(normal.dot(authored[i]!.normal), `${tier} side ${i}`).toBeGreaterThan(0.99)
    }
  }
})

test.each([3, 0])('of 10 instances, the %d that are drawn are in the tiers', async (count) => {
  const { later, lods, whole } = await deferred(`
    const group = new T.Group().add(new T.Mesh(new T.SphereGeometry(0.4, 64, 48), m))
    const copies = new T.InstancedMesh(new T.SphereGeometry(0.5, 64, 48), m, 10)
    for (let i = 0; i < 10; i++) {
      copies.setMatrixAt(i, new T.Matrix4().makeTranslation(2 + i * 2, 0, 0))
      copies.setColorAt(i, new T.Color('red'))
    }
    copies.count = ${count}
    return group.add(copies)`)
  expect(lods.lod0.drawnTriangles).toBe((1 + count) * 6016)
  expect([lods.lod1.kind, lods.lod2.kind]).toEqual([whole.lod1.kind, whole.lod2.kind])
  const copies: InstancedMesh[] = []
  const scene = await tierScene(later, 'lod1')
  scene.traverse((o) => (o as InstancedMesh).isInstancedMesh && copies.push(o as InstancedMesh))
  expect(copies.map((c) => [c.count, c.instanceColor!.count])).toEqual(
    count ? [[count, count]] : [],
  )
})

test('a 60 mm hole between four blocks merged in one mesh stays open in the deferred tiers', async () => {
  const { later } = await deferred(`
    const parts = []
    for (const s of [1, -1]) {
      parts.push(new T.BoxGeometry(0.97, 1, 0.2, 80, 1, 1).translate(s * 0.515, 0.5, 0))
      parts.push(new T.BoxGeometry(0.06, 0.47, 0.2, 1, 80, 1).translate(0, 0.5 + s * 0.265, 0))
    }
    return new T.Mesh(lib.BufferGeometryUtils.mergeGeometries(parts), m)`)
  const open = [-0.02, 0, 0.02].flatMap((x) => [-0.02, 0, 0.02].map((y) => frontRay(x, 0.5 + y)))
  await expectSightlines(later, open, [frontRay(0.1, 0.5), frontRay(-0.1, 0.5), frontRay(0, 0.6)])
})

test('what draws lines gets no tiers afterwards either, and an animated LOD0 none at all', async () => {
  const line = `const g = new T.Group().add(new T.Mesh(new T.SphereGeometry(0.5, 64, 48), m))
    const points = [new T.Vector3(), new T.Vector3(1, 1, 1)]
    return g.add(new T.Line(new T.BufferGeometry().setFromPoints(points), new T.LineBasicMaterial()))`
  const build = (body: string) =>
    `export function build({ THREE: T }) { const m = new T.MeshStandardMaterial(); ${body} }`
  const drawn = await compileGeometryScript({ code: build(line), deferLod: true })
  expect(drawn.lodDeferred).toBeUndefined()
  expect((await compileDeferredLods(drawn.glb))!.lods).toMatchObject({
    lod1: { kind: 'reuse', level: 0 },
    lod2: { kind: 'reuse', level: 1 },
  })
  const moving = await compileGeometryScript({
    code: build(`const leaf = new T.Mesh(new T.SphereGeometry(0.5, 64, 48), m)
      leaf.name = 'leaf'
      const root = new T.Group().add(leaf)
      root.animations = [new T.AnimationClip('open', 1, [
        new T.NumberKeyframeTrack('leaf.position[x]', [0, 1], [0, 1])])]
      return root`),
    deferLod: true,
  })
  expect(await compileDeferredLods(moving.glb)).toBeNull()
})
