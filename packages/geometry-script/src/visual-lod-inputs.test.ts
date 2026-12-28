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
  Raycaster,
  Vector3,
} from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { prepareAssetPipeline } from './asset-compiler-pipeline'
import { compileAuto, tierScene } from './visual-lod.testkit'
import { farBox, fittedBoxWithUvs } from './visual-lod-box'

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
const instances = (count: number, geometry = 'new T.BoxGeometry(1, 1, 1)', spare = 'red') => `
    const copies = new T.InstancedMesh(${geometry}, new T.MeshStandardMaterial(), 10)
    for (let i = 0; i < 10; i++) {
      copies.setMatrixAt(i, new T.Matrix4().makeTranslation(2 + i * 2, 0, 0))
      copies.setColorAt(i, new T.Color(i < ${count} ? 'red' : '${spare}'))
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
    expect(copies!.instanceColor!.count).toBe(2)
  }

  const recolored = await compileAuto(beside(instances(2, SPHERE, 'blue'), SPHERE))
  expect(new Uint8Array(recolored.glb)).toEqual(new Uint8Array(build.glb))
  expect(recolored.manifest.lods).toEqual(build.manifest.lods!)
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

test('an InstancedMesh that draws no copies changes no byte, triangle or tier', async () => {
  const empty = `
    const none = new T.InstancedMesh(${SPHERE}, new T.MeshStandardMaterial({ transparent: true, opacity: 0.5 }), 10)
    none.count = 0
    group.add(none)
    none.add(none.clone())`
  const without = await compileAuto(beside('', SPHERE))
  const beyond = await compileAuto(beside(empty, SPHERE))
  expect(without.manifest.lods!.lod2.kind).toBe('mesh')
  expect(beyond.manifest.lods).toEqual(without.manifest.lods!)
  expect(beyond.glb.byteLength).toBe(without.glb.byteLength)

  const holder = `${empty}
    none.name = 'holder'
    none.position.x = 3
    none.add(new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshStandardMaterial()))`
  const [child] = found<Mesh>(
    await tierScene(await compileAuto(beside(holder, SPHERE)), 'lod0'),
    (o) => (o as Mesh).isMesh && o.parent?.name === 'holder',
  )
  expect(child!.getWorldPosition(new Vector3()).x).toBeGreaterThan(1)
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

/**
 * Off-center points on every side of the 4 m cube standing on the floor: each has its own place on
 * both axes, so a mirrored, turned or shifted layout reads differently.
 */
const SIDES = [
  { name: '+x', point: [2, 1.25, 0.7], out: [1, 0, 0], uv: [1.3, 1.25] },
  { name: '-x', point: [-2, 1.25, 0.7], out: [-1, 0, 0], uv: [2.7, 1.25] },
  { name: '+y', point: [1.1, 4, 0.7], out: [0, 1, 0], uv: [3.1, 1.3] },
  { name: '-y', point: [1.1, 0, 0.7], out: [0, -1, 0], uv: [3.1, 2.7] },
  { name: '+z', point: [1.1, 1.25, 2], out: [0, 0, 1], uv: [3.1, 1.25] },
  { name: '-z', point: [1.1, 1.25, -2], out: [0, 0, -1], uv: [0.9, 1.25] },
] as const

/** What a viewer shades at each of those points: the UV and the interpolated normal. */
function shaded(scene: Object3D) {
  return SIDES.map(({ point, out }) => {
    const direction = new Vector3(...out)
    const origin = new Vector3(...point).addScaledVector(direction, 5)
    const [hit] = new Raycaster(origin, direction.clone().negate()).intersectObject(scene, true)
    return { uv: hit!.uv!, normal: hit!.normal!.clone().normalize() }
  })
}

const cube = (segments: number, normals = '') => `
  export function build({ THREE: T }) {
    const g = new T.BoxGeometry(4, 4, 4, ${segments}, ${segments}, ${segments})
    const { uv, normal: n } = g.attributes
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 4, uv.getY(i) * 4)
    ${normals}
    return new T.Mesh(g.translate(0, 2, 0), new T.MeshStandardMaterial())
  }`

test.each([8, 24])(
  'a 4 m cube of %d segments keeps its UVs and normals at every point in every tier',
  async (segments) => {
    const build = await compileAuto(cube(segments))
    expect(build.manifest.lods!.lod1.kind).toBe('mesh')
    expect(build.manifest.lods!.lod2).toMatchObject({ kind: 'mesh', cost: { drawnTriangles: 12 } })
    for (const tier of TIERS) {
      for (const [i, { uv, normal }] of shaded(await tierScene(build, tier)).entries()) {
        const side = SIDES[i]!
        expect(uv.x, `${tier} ${side.name} u`).toBeCloseTo(side.uv[0], 2)
        expect(uv.y, `${tier} ${side.name} v`).toBeCloseTo(side.uv[1], 2)
        expect(normal.dot(new Vector3(...side.out)), `${tier} ${side.name}`).toBeGreaterThan(0.999)
      }
    }
  },
)

// three turns the UVs of a rounded side with its segments and radius, by a rounding error.
test.each([
  [8, 0.2],
  [24, 0.2],
  [24, 0.4],
])(
  'a box with edges rounded in %d segments of radius %p keeps the UVs of its sides in every tier',
  async (segments, radius) => {
    const build = await compileAuto(`
    import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
    export function build({ THREE: T }) {
      const g = new RoundedBoxGeometry(4, 4, 4, ${segments}, ${radius})
      return new T.Mesh(g.translate(0, 2, 0), new T.MeshStandardMaterial())
    }`)
    expect(build.manifest.lods).toMatchObject({ lod1: { kind: 'mesh' }, lod2: { kind: 'mesh' } })
    const authored = shaded(await tierScene(build, 'lod0'))
    for (const tier of ['lod1', 'lod2'] as const) {
      for (const [i, { uv }] of shaded(await tierScene(build, tier)).entries()) {
        expect(uv.distanceTo(authored[i]!.uv), `${tier} ${SIDES[i]!.name}`).toBeLessThan(0.01)
      }
    }
  },
)

test('a far box follows the sides of a box whose rounded edges start almost flat', () => {
  const rounded = new Mesh(new RoundedBoxGeometry(4, 4, 4, 60, 0.2).translate(0, 2, 0))
  const box = new Box3(new Vector3(-2, 0, -2), new Vector3(2, 4, 2))
  const proxy = shaded(new Mesh(farBox(box, rounded)))
  for (const [i, { uv }] of shaded(rounded).entries())
    expect(uv.distanceTo(proxy[i]!.uv), SIDES[i]!.name).toBeLessThan(0.01)
})

const bent = (normal: string) =>
  cube(
    8,
    `const p = g.attributes.position
    for (let i = 0; i < n.count; i++) n.setXYZ(i, ${normal})
    g.normalizeNormals()`,
  )

test.each([3, 12, 40])(
  'a cube shaded like a cushion, normals bent by p/%d, keeps them and its UVs in every tier',
  async (firmness) => {
    const build = await compileAuto(
      bent(
        `n.getX(i) + p.getX(i) / ${firmness}, n.getY(i) + p.getY(i) / ${firmness}, n.getZ(i) + p.getZ(i) / ${firmness}`,
      ),
    )
    expect(build.manifest.lods).toMatchObject({ lod1: { kind: 'mesh' }, lod2: REUSE_ALL[1] })
    for (const tier of TIERS) {
      for (const [i, { uv, normal }] of shaded(await tierScene(build, tier)).entries()) {
        const { name, point, out, uv: mapped } = SIDES[i]!
        const [x, y, z] = point
        const authored = new Vector3(x, y - 2, z)
          .divideScalar(firmness)
          .add(new Vector3(...out))
          .normalize()
        const tilt = authored.angleTo(new Vector3(...out))
        expect(normal.angleTo(authored), `${tier} ${name}`).toBeLessThan(tilt / 5)
        expect(uv.x, `${tier} ${name} u`).toBeCloseTo(mapped[0], 2)
        expect(uv.y, `${tier} ${name} v`).toBeCloseTo(mapped[1], 2)
      }
    }
  },
)

test('a cube with rough normals, which stop the simplifier, only has authored vertices in every tier', async () => {
  const build = await compileAuto(
    bent(
      'n.getX(i) + 0.4 * Math.sin(i * 7), n.getY(i) + 0.4 * Math.sin(i * 13), n.getZ(i) + 0.4 * Math.sin(i * 17)',
    ),
  )
  expect(build.manifest.lods).toMatchObject({ lod1: { kind: 'mesh' }, lod2: REUSE_ALL[1] })
  for (const tier of TIERS) {
    for (const [i, { uv }] of shaded(await tierScene(build, tier)).entries()) {
      expect(uv.x, `${tier} ${SIDES[i]!.name} u`).toBeCloseTo(SIDES[i]!.uv[0], 2)
      expect(uv.y, `${tier} ${SIDES[i]!.name} v`).toBeCloseTo(SIDES[i]!.uv[1], 2)
    }
  }
  const vertices = async (tier: (typeof TIERS)[number]) => {
    const [mesh] = found<Mesh>(await tierScene(build, tier), (o) => (o as Mesh).isMesh)
    const { position, normal, uv } = mesh!.geometry.attributes
    return Array.from({ length: position!.count }, (_, i) =>
      [position, normal, uv]
        .flatMap((a) => Array.from({ length: a!.itemSize }, (_, c) => a!.getComponent(i, c)))
        .map((value) => (Math.round(value * 1e3) / 1e3 + 0).toFixed(3))
        .join(' '),
    )
  }
  const authored = new Set(await vertices('lod0'))
  for (const tier of ['lod1', 'lod2'] as const) {
    const lost = (await vertices(tier)).filter((vertex) => !authored.has(vertex))
    expect(lost, tier).toEqual([])
  }
})

test('a box fitted over a component keeps its UVs, and is refused where it would shade otherwise', () => {
  const source = new BoxGeometry(4, 2, 1, 6, 6, 6)
  const { uv, normal } = source.attributes
  for (let i = 0; i < uv!.count; i++) uv!.setXY(i, 3 - uv!.getX(i) * 4, uv!.getY(i) * 2)
  source.computeBoundingBox()
  const vertices = Array.from(source.index!.array)
  const fitted = new Mesh(fittedBoxWithUvs(source.boundingBox!, vertices, source)!)
  const original = new Mesh(source)
  expect(fitted.geometry.index!.count).toBe(36)
  for (const axis of [0, 1, 2]) {
    for (const sign of [1, -1]) {
      const direction = new Vector3().setComponent(axis, -sign)
      const origin = new Vector3(0.7, 0.4, 0.3).setComponent(axis, sign * 9)
      const [a, b] = [fitted, original].map(
        (m) => new Raycaster(origin, direction).intersectObject(m)[0]!,
      )
      expect(a!.uv!.distanceTo(b!.uv!), `${axis} ${sign}`).toBeLessThan(1e-4)
    }
  }
  normal!.setXYZ(0, 0.9, 0.43, 0)
  expect(fittedBoxWithUvs(source.boundingBox!, vertices, source)).toBeNull()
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
