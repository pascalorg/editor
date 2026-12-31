import { expect, test } from 'bun:test'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import {
  compileAssetPipeline,
  compileGeometryScript,
  hasDegenerateUvs,
  inspectGeometryUvs,
  runAutoLodPass,
  runAutoUvPass,
} from './index'

async function readMeshes(bytes: ArrayBuffer) {
  const { scene } = await new GLTFLoader().parseAsync(bytes, '')
  return scene.getObjectsByProperty('isMesh', true) as THREE.Mesh[]
}

function attributes(bytes: ArrayBuffer) {
  const chunk = new Uint8Array(bytes, 20, new DataView(bytes).getUint32(12, true))
  const doc = JSON.parse(new TextDecoder().decode(chunk))
  return doc.meshes.flatMap((mesh: { primitives: { attributes: Record<string, number> }[] }) =>
    mesh.primitives.map((p) => p.attributes),
  ) as Record<string, number>[]
}

test('a bare plane exports a single metric UV stream shared by all three channels', async () => {
  const result = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.PlaneGeometry(3, 2).deleteAttribute('uv').deleteAttribute('normal')
      return new T.Mesh(g)
    }`,
  })
  expect(result.manifest.uv).toEqual({
    primitiveCount: 1,
    missingTexcoord0: 0,
    missingAoTexcoord: 0,
    missingUv2Slots: [],
  })
  const [mesh] = await readMeshes(result.glb)
  expect(Array.from(mesh!.geometry.getAttribute('uv').array)).toEqual([
    -1.5, 1, 1.5, 1, -1.5, -1, 1.5, -1,
  ])
  expect(mesh!.geometry.getAttribute('normal').getZ(0)).toBeCloseTo(1)
  const [attrs] = attributes(result.glb)
  expect(attrs!.TEXCOORD_1).toBe(attrs!.TEXCOORD_0)
  expect(attrs!.TEXCOORD_2).toBe(attrs!.TEXCOORD_0)
})

test('invalid primary and secondary UVs are healed while authored channels stay intact', async () => {
  for (const data of [
    Array(8).fill(0),
    [0, 1, 0, 0, 0, 2, 0, 3],
    [0, 0, 1, 1, 2, 2, 3, 3],
    [0, 0, 1, 0, 0, 1, 1, Number.NaN],
  ]) {
    const geometry = new THREE.PlaneGeometry(2, 3)
    const good = geometry.getAttribute('uv')
    const authored = Array.from(good.array)
    geometry.setAttribute('uv1', good)
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(data, 2))
    geometry.setAttribute('uv2', geometry.getAttribute('uv'))
    const mesh = new THREE.Mesh(geometry)
    expect(hasDegenerateUvs(geometry)).toBe(true)
    expect(runAutoUvPass(mesh)).toEqual({
      meshesChecked: 1,
      synthesizedUv0: 0,
      healedDegenerateUv0: 1,
      synthesizedUv1: 0,
      synthesizedUv2: 1,
    })
    expect(hasDegenerateUvs(mesh.geometry)).toBe(false)
    expect(mesh.geometry.getAttribute('uv2')).toBe(mesh.geometry.getAttribute('uv'))
    expect(mesh.geometry.getAttribute('uv1')).toBe(good)
    expect(Array.from(good.array)).toEqual(authored)
    const uv = mesh.geometry.getAttribute('uv')
    runAutoUvPass(mesh)
    expect(mesh.geometry.getAttribute('uv')).toBe(uv)
  }
})

for (const mapping of ['missing', 'degenerate', 'authored'] as const) {
  test(`tangents follow ${mapping} UV0 through projection and GLB export`, async () => {
    const geometry = new THREE.PlaneGeometry(2, 1)
    geometry.computeTangents()
    const tangent = geometry.getAttribute('tangent')
    const values = Array.from(tangent.array)
    if (mapping === 'missing') geometry.deleteAttribute('uv')
    if (mapping === 'degenerate') geometry.getAttribute('uv').array.fill(0)
    const mesh = new THREE.Mesh(geometry)
    const { glb } = await compileAssetPipeline(mesh, { autoLod: false })
    const [attrs] = attributes(glb)
    expect(attrs!.TEXCOORD_0).toBeDefined()
    runAutoUvPass(mesh)
    expect(hasDegenerateUvs(mesh.geometry)).toBe(false)
    expect(geometry.getAttribute('tangent')).toBe(tangent)
    if (mapping === 'authored') {
      expect(mesh.geometry.getAttribute('tangent')).toBe(tangent)
      expect(Array.from(tangent.array)).toEqual(values)
      expect(attrs!.TANGENT).toBeDefined()
      const [decoded] = await readMeshes(glb)
      expect(Array.from(decoded!.geometry.getAttribute('tangent').array)).toEqual(values)
    } else {
      expect(mesh.geometry.hasAttribute('tangent')).toBe(false)
      expect(attrs!.TANGENT).toBeUndefined()
    }
  })
}

test('indexed corners and non-indexed instances project each face on its own metric plane', async () => {
  for (const indexed of [true, false]) {
    const source = new THREE.BufferGeometry()
    source.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3], 3),
    )
    source.setIndex([0, 1, 2, 0, 2, 3, 0, 3, 1])
    const mesh = new THREE.InstancedMesh(
      indexed ? source : source.toNonIndexed(),
      new THREE.MeshStandardMaterial(),
      3,
    )
    mesh.scale.set(4, 1, 2)
    const group = new THREE.Group().add(mesh)
    for (const name of ['collider', 'cutout', 'cut:wall', 'cut:ceiling', 'cut:slab']) {
      const helper = new THREE.Group()
      helper.name = name
      helper.add(new THREE.Mesh(source))
      group.add(helper)
    }
    const hidden = new THREE.Mesh(source)
    hidden.visible = false
    group.add(hidden)
    expect(runAutoUvPass(group).meshesChecked).toBe(1)
    expect(source.hasAttribute('uv')).toBe(false)
    expect(mesh.count).toBe(3)
    const g = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry
    expect(Array.from(g.getAttribute('uv').array)).toEqual([
      0, 0, 4, 0, 0, 2, 0, 0, 0, 2, 6, 0, 0, 0, 0, 6, 4, 0,
    ])
    expect(Array.from(g.getAttribute('normal').array).every(Number.isFinite)).toBe(true)
  }
})

test('merging, welding and LOD generation keep a single accessor for identical UV streams', async () => {
  const result = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const group = new T.Group()
      const m = new T.MeshStandardMaterial()
      for (const x of [-1, 1]) {
        const g = new T.BoxGeometry(1, 1, 1, 16, 16, 16)
        g.getAttribute('uv').array.fill(0)
        const mesh = new T.Mesh(g, m)
        mesh.position.x = x
        group.add(mesh)
      }
      return group
    }`,
  })
  expect(result.manifest.lods!.lod1.kind).toBe('mesh')
  expect(result.manifest.lods!.lod2.kind).toBe('mesh')
  for (const bytes of [result.glb, ...Object.values(result.sidecars!)]) {
    for (const attrs of attributes(bytes)) {
      expect(attrs.TEXCOORD_0).toBeDefined()
      expect(attrs.TEXCOORD_1).toBe(attrs.TEXCOORD_0)
      expect(attrs.TEXCOORD_2).toBe(attrs.TEXCOORD_0)
    }
  }
})

const heavy = `export function build({ THREE: T }) {
  const mat = new T.MeshStandardMaterial()
  mat.name = 'slot_frame'
  return new T.Mesh(new T.BoxGeometry(1, 1, 1, 16, 16, 16), mat)
}`
const thin = `export const lodPolicy = 'preserve_thin'\n${heavy}`

test('thin meshes skip both automatic tiers and input policies override script policies', async () => {
  for (const input of [
    { code: thin },
    { code: heavy, lodPolicy: 'preserve_thin' as const },
    { code: heavy, pipeline: { lodPolicy: 'preserve_thin' as const } },
  ]) {
    const result = await compileGeometryScript(input)
    expect(result.manifest.lods).toMatchObject({
      lod0: { drawnTriangles: 3072, storedBytes: result.glb.byteLength },
      lod1: { kind: 'reuse', level: 0 },
      lod2: { kind: 'reuse', level: 1 },
    })
    expect(result.sidecars).toEqual({})
  }
  const override = await compileGeometryScript({ code: thin, lodPolicy: 'auto' })
  expect(override.manifest.lods?.lod1.kind).toBe('mesh')
  for (const bad of [`'none'`, 'false', 'null']) {
    await expect(
      compileGeometryScript({ code: `export const lodPolicy = ${bad}\n${heavy}` }),
    ).rejects.toThrow(/lodPolicy.*auto.*preserve_thin/)
  }
  await expect(compileGeometryScript({ code: heavy, lodPolicy: 'bad' as never })).rejects.toThrow(
    /lodPolicy/,
  )
})

test('preserve_thin accepts a valid custom tier and reuses it when the other hook is invalid', async () => {
  const result = await compileGeometryScript({
    code: `${thin}
    export function buildLod({ THREE: T, level }) {
      const mat = new T.MeshStandardMaterial()
      mat.name = level === 1 ? 'slot_frame' : 'slot_unknown'
      const proxy = new T.Mesh(new T.BoxGeometry().deleteAttribute('uv'), mat)
      proxy.name = 'handmade'
      return proxy
    }`,
  })
  const { lod1, lod2 } = result.manifest.lods!
  if (lod1.kind !== 'mesh') throw new Error('Missing authored mid tier')
  const [mesh] = await readMeshes(result.sidecars![lod1.artifact]!)
  expect(mesh!.name).toBe('handmade')
  expect(mesh!.geometry.hasAttribute('uv2')).toBe(true)
  expect(lod2).toEqual({ kind: 'reuse', level: 1 })
})

const rings = `export function build({ THREE: T, lib }) {
  const group = new T.Group()
  for (let j = 0; j < 2; j++) {
    const m = new T.MeshStandardMaterial()
    m.name = j ? 'slot_sides' : 'slot_front'
    const pieces = Array.from({length: 15}, (_, i) =>
      new T.TorusGeometry(.09, .025, 6, 9).translate(i % 8 * .3, Math.floor(i / 8) * .21, j * .45))
    const g = lib.BufferGeometryUtils.mergeGeometries(pieces).deleteAttribute('uv')
    group.add(new T.Mesh(g, m))
  }
  return group
}`

async function checkTiers(
  result: Awaited<ReturnType<typeof compileGeometryScript>>,
  expectedFar: 'mesh' | 'reuse' = 'mesh',
) {
  const { GeometryArtifactManifest } = await import('@pascal-app/core/schema')
  const { lod0, lod1, lod2 } = GeometryArtifactManifest.parse(result.manifest).lods!
  expect(lod0.drawnTriangles).toBeGreaterThan(2500)
  const base = new THREE.Box3(
    new THREE.Vector3(...result.manifest.bounds.min),
    new THREE.Vector3(...result.manifest.bounds.max),
  )
  const tolerance = 0.04 * base.getSize(new THREE.Vector3()).length()
  const meshTiers = expectedFar === 'mesh' ? [lod1, lod2] : [lod1]
  for (const tier of meshTiers) {
    expect(tier.kind).toBe('mesh')
    if (tier.kind !== 'mesh') throw new Error('Missing tier')
    const bytes = result.sidecars![tier.artifact]!
    expect(bytes.byteLength).toBe(tier.cost.storedBytes)
    expect(bytes.byteLength).toBeLessThanOrEqual(
      tier === lod1 ? Math.min(524288, lod0.storedBytes / 2) : 16384,
    )
    expect(tier.cost.drawnTriangles).toBeLessThanOrEqual(
      tier === lod1 ? 0.35 * lod0.drawnTriangles : 48,
    )
    const { scene } = await new GLTFLoader().parseAsync(bytes, '')
    const bounds = new THREE.Box3().setFromObject(scene)
    expect(bounds.min.distanceTo(base.min)).toBeLessThanOrEqual(tolerance)
    expect(bounds.max.distanceTo(base.max)).toBeLessThanOrEqual(tolerance)
    const meshes = scene.getObjectsByProperty('isMesh', true) as THREE.Mesh[]
    expect(meshes).not.toBeEmpty()
    for (const mesh of meshes) {
      for (const channel of ['uv', 'uv1', 'uv2']) {
        expect(hasDegenerateUvs(mesh.geometry, channel)).toBe(false)
      }
    }
  }
  if (expectedFar === 'reuse') {
    expect(lod2).toEqual({ kind: 'reuse', level: 1 })
  }
}

test('disconnected curved components get a reduced mid with both material slots', async () => {
  const result = await compileGeometryScript({ code: rings })
  await checkTiers(result, 'reuse')
  const mid = result.manifest.lods!.lod1
  if (mid.kind !== 'mesh') throw new Error('Missing tier')
  expect(mid.slotIds.sort()).toEqual(['front', 'sides'])
  const meshes = await readMeshes(result.sidecars![mid.artifact]!)
  for (const mesh of meshes) {
    const { geometry: g } = mesh
    const uv = g.getAttribute('uv')
    const at = (i: number) => {
      const vertex = g.index!.getX(i)
      return new THREE.Vector2(uv.getX(vertex), uv.getY(vertex))
    }
    let collapsed = 0
    for (let i = 0; i < g.index!.count; i += 3) {
      const area = at(i + 1)
        .sub(at(i))
        .cross(at(i + 2).sub(at(i)))
      if (area === 0) collapsed++
    }
    expect(collapsed).toBe(0)
  }
  expect(meshes.map((m) => (m.material as THREE.Material).name).sort()).toEqual([
    'slot_front',
    'slot_sides',
  ])
})

test('an oversized clipped far proxy is decimated within the V1 budget', async () => {
  const polygon = Array.from({ length: 16 }, (_, i) => [
    Math.cos((i * Math.PI) / 8),
    Math.sin((i * Math.PI) / 8),
  ])
  const result = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      return new T.Mesh(new T.BoxGeometry(2.4, .3, 2.4, 40, 1, 40), new T.MeshStandardMaterial())
    }`,
    inputs: { polygon },
  })
  await checkTiers(result)
  const far = result.manifest.lods!.lod2
  if (far.kind !== 'mesh') throw new Error('Missing far')
  const [disk] = await readMeshes(result.sidecars![far.artifact]!)
  for (let i = 0; i < 48; i++) {
    const angle = ((i + 0.5) * Math.PI) / 24
    const origin = new THREE.Vector3(Math.cos(angle) * 2, 0, Math.sin(angle) * 2)
    const ray = new THREE.Raycaster(origin, origin.clone().normalize().negate())
    expect(ray.intersectObject(disk!)[0]?.distance).toBeLessThan(1.15)
  }
  const down = new THREE.Vector3(0, -1, 0)
  for (let x = -0.8; x <= 0.8; x += 0.1) {
    for (let z = -0.8; z <= 0.8; z += 0.1) {
      if (Math.hypot(x, z) > 0.85) continue
      const ray = new THREE.Raycaster(new THREE.Vector3(x, 1, z), down)
      expect(ray.intersectObject(disk!)[0]?.point.y).toBeCloseTo(0.15)
    }
  }
})

test('only heavy repeated assets without a cheaper mid trigger the warning', async () => {
  const polygon = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ]
  const instanceCode = thin
    .replace('new T.Mesh(', 'new T.InstancedMesh(')
    .replace(', mat)', ', mat, 5)')
  for (const [input, drawnTriangles] of [
    [{ code: instanceCode }, 15360],
    [{ code: instanceCode, inputs: { polygon } }, 15360],
    [{ code: thin, repeatCount: 5 }, 3072],
    [{ code: heavy, pipeline: { lodPolicy: 'preserve_thin', repeatCount: 5 } }, 3072],
  ] as const) {
    const result = await compileGeometryScript(input)
    expect(result.diagnostics).toEqual([
      {
        severity: 'warning',
        code: 'heavy_geometry_repeated_without_lod',
        drawnTriangles,
        repeatCount: 5,
        lodPolicy: 'preserve_thin',
        message: expect.stringContaining('LOD'),
      },
    ])
  }
  for (const input of [
    { code: thin, repeatCount: 4 },
    {
      code: thin.replace(
        'new T.BoxGeometry(1, 1, 1, 16, 16, 16)',
        'new T.PlaneGeometry(1, 1, 50, 25)',
      ),
      repeatCount: 5,
    },
    { code: heavy, repeatCount: 5 },
  ]) {
    expect((await compileGeometryScript(input)).diagnostics).toEqual([])
  }
})

test('standalone replay can compare the same source with both passes off and on', async () => {
  const geometry = new THREE.BoxGeometry(1, 1, 1, 16, 16, 16).deleteAttribute('uv')
  const source = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ name: 'slot_panel' }))
  const hidden = new THREE.Mesh(new THREE.PlaneGeometry())
  hidden.visible = false
  source.add(hidden)
  const healed = await compileAssetPipeline(source)
  expect(hidden.geometry.hasAttribute('uv2')).toBe(false)
  expect(healed.uvReport?.synthesizedUv0).toBe(1)
  expect(inspectGeometryUvs(healed.glb).uv.missingTexcoord0).toBe(0)
  expect(healed.lods?.lod1.kind).toBe('mesh')
  const raw = await compileAssetPipeline(source, { autoUv: false, autoLod: false, repeatCount: 6 })
  expect(inspectGeometryUvs(raw.glb).uv.missingTexcoord0).toBe(1)
  expect(raw.lods?.lod1.kind).toBe('reuse')
  expect(raw.sidecars).toEqual({})
  expect(raw.diagnostics[0]?.code).toBe('heavy_geometry_repeated_without_lod')
  expect((await runAutoLodPass(source, raw.glb))?.lods.lod1.kind).toBe('mesh')
  expect(source.geometry.hasAttribute('uv')).toBe(false)
})

test('expensive inputs still fail before automatic simplification', async () => {
  await expect(
    compileGeometryScript({
      code: `export function build({ THREE: T }) {
      const group = new T.Group()
      for (let i=0; i<33; i++) group.add(new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial({name:'slot_' + i})))
      return group
    }`,
    }),
  ).rejects.toThrow(/materials exceeds the 32 limit/)
  await expect(
    compileGeometryScript({
      code: heavy.replace('16, 16, 16', '160, 160, 160'),
    }),
  ).rejects.toThrow(/triangles exceeds the 300000 limit/)
  await expect(
    compileGeometryScript({
      code: heavy.replace('new T.Mesh(', 'new T.InstancedMesh(').replace(', mat)', ', mat, 4000)'),
    }),
  ).rejects.toThrow(/triangles drawn exceeds the 10000000 limit/)
})

test('interleaved invalid UVs do not invalidate finite positions or normals', async () => {
  const result = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const buf = new T.InterleavedBuffer(new Float32Array([
        0,0,0, 0,0,1, 0,0, 1,0,0, 0,0,1, 1,0, 0,1,0, 0,0,1, 0,NaN
      ]), 8)
      const g = new T.BufferGeometry().setIndex([0, 1, 2])
      g.setAttribute('position', new T.InterleavedBufferAttribute(buf, 3, 0))
      g.setAttribute('normal', new T.InterleavedBufferAttribute(buf, 3, 3))
      g.setAttribute('uv', new T.InterleavedBufferAttribute(buf, 2, 6))
      return new T.Mesh(g)
    }`,
  })
  const [mesh] = await readMeshes(result.glb)
  expect(Array.from(mesh!.geometry.getAttribute('uv').array)).toEqual([0, 0, 1, 0, 0, 1])
  expect(mesh!.geometry.getAttribute('normal').getZ(1)).toBe(1)
})

test('authored mappings survive export and shared helpers keep their original layout', async () => {
  const geometry = new THREE.PlaneGeometry(10, 5)
  const authored = geometry.getAttribute('uv')
  const mesh = new THREE.Mesh(geometry)
  const helper = new THREE.Mesh(geometry)
  helper.name = 'collider'
  runAutoUvPass(new THREE.Group().add(mesh, helper))
  expect(mesh.geometry.getAttribute('uv')).toBe(authored)
  expect(helper.geometry.hasAttribute('uv2')).toBe(false)
  const result = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      return new T.Mesh(new T.PlaneGeometry(10, 5))
    }`,
  })
  const [decoded] = await readMeshes(result.glb)
  expect(Array.from(decoded!.geometry.getAttribute('uv').array)).toEqual([0, 1, 1, 1, 0, 0, 1, 0])
})

test('uniformly scaled instances share one metric mapping', async () => {
  const mesh = new THREE.InstancedMesh(
    new THREE.PlaneGeometry().deleteAttribute('uv'),
    new THREE.MeshStandardMaterial(),
    5,
  )
  for (let i = 0; i < 5; i++)
    mesh.setMatrixAt(i, new THREE.Matrix4().makeScale(4, 2, 1).setPosition(i * 5, 0, 0))
  runAutoUvPass(mesh)
  expect(Array.from(mesh.geometry.getAttribute('uv').array)).toEqual([-2, 1, 2, 1, -2, -1, 2, -1])
})

test('the GLB audit skips helper subtrees but covers every exported visual primitive', async () => {
  const result = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const bare = () => new T.Mesh(new T.PlaneGeometry().deleteAttribute('uv'))
      const helper = new T.Group().add(bare())
      helper.name = 'collider'
      const hidden = bare()
      hidden.visible = false
      return new T.Group().add(bare(), helper, hidden)
    }`,
  })
  expect(result.manifest.uv).toEqual({
    primitiveCount: 2,
    missingTexcoord0: 0,
    missingAoTexcoord: 0,
    missingUv2Slots: [],
  })
  expect(result.diagnostics).toEqual([])
})
