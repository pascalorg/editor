import { expect, spyOn, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  type InstancedMesh,
  type Line,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  type Points,
} from 'three'
import { prepareAssetPipeline } from './asset-compiler-pipeline'
import { compileAuto, tierScene } from './visual-lod.testkit'

const TIERS = ['lod0', 'lod1', 'lod2'] as const
const REUSE_ALL = [
  { kind: 'reuse', level: 0 },
  { kind: 'reuse', level: 1 },
] as const

/** A box, or a dense sphere that earns its own tiers, beside whatever `added` puts in the group. */
const beside = (added: string, base = 'new T.BoxGeometry(1, 1, 1)') => `
  export function build({ THREE: T }) {
    const group = new T.Group()
    group.add(new T.Mesh(${base}, new T.MeshStandardMaterial()))
    ${added}
    return group
  }`
const SPHERE = 'new T.SphereGeometry(0.5, 64, 48)'
const path = (points: number) =>
  `new T.BufferGeometry().setFromPoints(Array.from({ length: ${points} }, (_, i) => new T.Vector3(i * 0.2, i * 0.2, 0)))`
const instances = (count: number, geometry = 'new T.BoxGeometry(1, 1, 1)') => `
    const copies = new T.InstancedMesh(${geometry}, new T.MeshStandardMaterial(), 10)
    for (let i = 0; i < 10; i++) {
      copies.setMatrixAt(i, new T.Matrix4().makeTranslation(2 + i * 2, 0, 0))
      copies.setColorAt(i, new T.Color('red'))
    }
    copies.count = ${count}
    group.add(copies)`

const found = <T extends Object3D>(scene: Object3D, is: (object: Object3D) => unknown) => {
  const objects: T[] = []
  scene.traverse((object) => {
    if (is(object)) objects.push(object as T)
  })
  return objects
}

// Two points are two thirds of a triangle; three count as a whole one, and lost the line from LOD1.
test.each([
  ['a line of 2 points', `new T.Line(${path(2)}, new T.LineBasicMaterial())`],
  ['a line of 3 points', `new T.Line(${path(3)}, new T.LineBasicMaterial())`],
  ['2 points', `new T.Points(${path(2)}, new T.PointsMaterial())`],
])('%s beside a mesh is drawn by every tier and has no triangles', async (_, object) => {
  for (const [base, triangles] of [[undefined, 12] as const, [SPHERE, 6016] as const]) {
    const build = await compileAuto(beside(`group.add(${object})`, base))
    const { lod0, lod1, lod2 } = build.manifest.lods!
    expect(lod0).toMatchObject({ drawnTriangles: triangles, drawGroups: 2 })
    expect([lod1, lod2]).toEqual([...REUSE_ALL])
    const drawn = found<Line | Points>(
      await tierScene(build, 'lod2'),
      (o) => (o as Line).isLine || (o as Points).isPoints,
    )
    expect(drawn).toHaveLength(1)
  }
})

test('a colored InstancedMesh counts and draws only its active copies in every tier', async () => {
  const small = await compileAuto(beside(instances(2)))
  expect(small.manifest.lods!.lod0).toMatchObject({ storedTriangles: 24, drawnTriangles: 36 })

  const build = await compileAuto(beside(instances(2, SPHERE), SPHERE))
  const { lod0, lod1 } = build.manifest.lods!
  expect(lod0.drawnTriangles).toBe(3 * 6016)
  expect(lod1.kind).toBe('mesh')
  for (const tier of ['lod0', 'lod1'] as const) {
    const [copies] = found<InstancedMesh>(
      await tierScene(build, tier),
      (o) => (o as InstancedMesh).isInstancedMesh,
    )
    expect(copies!.count).toBe(2)
  }
})

test('an InstancedMesh that draws no copies costs nothing and leaves every tier loadable', async () => {
  const small = await compileAuto(beside(instances(0)))
  expect(small.manifest.lods!.lod0).toMatchObject({ drawnTriangles: 12, drawGroups: 1 })

  const build = await compileAuto(beside(instances(0, SPHERE), SPHERE))
  expect(build.manifest.lods!.lod0.drawnTriangles).toBe(6016)
  expect(build.manifest.lods!.lod1.kind).toBe('mesh')
  for (const tier of TIERS) {
    const meshes = found<Mesh>(await tierScene(build, tier), (o) => (o as Mesh).isMesh)
    expect(meshes).toHaveLength(1)
  }
})

test('tiers that cannot be made are reported and leave the base alone', async () => {
  const root = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  const passes = await prepareAssetPipeline(
    root,
    {},
    {
      eligible: true,
      meshes: [root],
      bounds: new Box3().setFromObject(root),
    },
  )
  expect(await passes.encodeLods(new ArrayBuffer(64))).toBeNull()
  expect(passes.diagnostics(12)).toEqual([
    expect.objectContaining({ code: 'visual_lods_failed', severity: 'warning' }),
  ])
})

const offCenter = (hook: string) => `
  let made
  const box = (T, segments) =>
    new T.Mesh(new T.BoxGeometry(1, 1, 1, segments, segments, segments).translate(8, 0, 0),
      new T.MeshStandardMaterial({ name: 'slot_body' }))
  export function build({ THREE: T }) { return box(T, 12) }
  export function buildLod({ level, THREE: T }) { ${hook} }`

test.each([
  ['returns the same mesh twice', 'return (made ??= box(T, 1))'],
  [
    'moves the first mesh while building the second',
    'if (level === 2) made.geometry.translate(5, 0, 0), made.position.x = 3; else return (made = box(T, 1)); return box(T, 1)',
  ],
])('both tiers keep the bounds of the base when buildLod %s', async (_, hook) => {
  const build = await compileAuto(offCenter(hook))
  const { lod1, lod2 } = build.manifest.lods!
  // Twelve triangles each: the authored boxes, not automatic tiers.
  expect([lod1, lod2]).toMatchObject([
    { kind: 'mesh', cost: { drawnTriangles: 12 } },
    { kind: 'mesh', cost: { drawnTriangles: 12 } },
  ])
  for (const tier of TIERS) {
    const { min, max } = new Box3().setFromObject(await tierScene(build, tier))
    expect([min.x, max.x], tier).toEqual([-0.5, 0.5])
  }
})

/** How far the UVs of each side of a decoded box reach, side by side. */
function faceSpans(scene: Object3D) {
  const sides = new Map<string, number[]>()
  for (const mesh of found<Mesh>(scene, (o) => (o as Mesh).isMesh)) {
    const { normal, uv } = mesh.geometry.attributes
    for (let i = 0; i < uv!.count; i++) {
      const n = [normal!.getX(i), normal!.getY(i), normal!.getZ(i)]
      const axis = n.findIndex((c) => Math.abs(c) === Math.max(...n.map(Math.abs)))
      const key = `${axis}${n[axis]! > 0}`
      const [u, v] = [uv!.getX(i), uv!.getY(i)]
      const [a, b, c, d] = sides.get(key) ?? [u, u, v, v]
      sides.set(key, [Math.min(a!, u), Math.max(b!, u), Math.min(c!, v), Math.max(d!, v)])
    }
  }
  return [...sides.values()].map(([a, b, c, d]) => [b! - a!, d! - c!])
}

test.each([
  ['the simplifier reduces', 24, ''],
  // Bent normals stop the simplifier, so a box is fitted instead.
  [
    'only a fitted box replaces',
    8,
    'for (let i = 0; i < n.count; i++) n.setXYZ(i, n.getX(i) + 0.4 * Math.sin(i * 7), n.getY(i) + 0.4 * Math.sin(i * 13), n.getZ(i) + 0.4 * Math.sin(i * 17))',
  ],
])('a 4 m cube %s keeps 4 x 4 m of UVs on every side in every tier', async (_, segments, bend) => {
  const build = await compileAuto(`export function build({ THREE: T }) {
    const g = new T.BoxGeometry(4, 4, 4, ${segments}, ${segments}, ${segments}), { uv, normal: n } = g.attributes
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 4, uv.getY(i) * 4)
    ${bend}
    g.normalizeNormals()
    return new T.Mesh(g, new T.MeshStandardMaterial())
  }`)
  expect(build.manifest.lods!.lod1.kind).toBe('mesh')
  expect(build.manifest.lods!.lod2.kind).toBe('mesh')
  for (const tier of TIERS) {
    const spans = faceSpans(await tierScene(build, tier))
    expect(spans, tier).toHaveLength(6)
    for (const span of spans.flat()) expect(span, tier).toBeCloseTo(4, 1)
  }
})

test('a busy machine gets the same tiers and hashes as an idle one', async () => {
  // Openings, an open boundary and a far proxy: every check that once watched the clock.
  const code = `export function build({ THREE: T }) {
    const m = new T.MeshStandardMaterial(), group = new T.Group()
    const s = new T.Shape([[0, 0], [2, 0], [2, 1], [0, 1]].map(([x, y]) => new T.Vector2(x, y)))
    for (const x of [0.5, 1.5]) s.holes.push(new T.Path().absarc(x, 0.5, 0.2, 0, Math.PI * 2, true))
    group.add(new T.Mesh(new T.ExtrudeGeometry(s, { depth: 0.1, bevelEnabled: false, curveSegments: 48 }), m))
    for (const x of [0.5, 1.5]) {
      const tube = new T.Mesh(new T.CylinderGeometry(0.05, 0.05, 1, 64, 12, true), m)
      tube.position.set(x, 1.5, 0.05)
      group.add(tube)
    }
    const solid = new T.Mesh(new T.SphereGeometry(0.3, 64, 48), m)
    solid.position.set(1, 1.4, 0.05)
    group.add(solid)
    return group
  }`
  const box = `export function build({ THREE: T }) {
    return new T.Mesh(new T.CylinderGeometry(0.4, 0.4, 1, 64, 24), new T.MeshStandardMaterial())
  }`
  for (const script of [code, box]) {
    const idle = await compileAuto(script)
    expect(idle.manifest.lods!.lod1.kind).toBe('mesh')
    let time = performance.now()
    const clock = spyOn(performance, 'now').mockImplementation(() => (time += 10_000))
    try {
      expect((await compileAuto(script)).manifest.lods).toEqual(idle.manifest.lods!)
    } finally {
      clock.mockRestore()
    }
  }
})
