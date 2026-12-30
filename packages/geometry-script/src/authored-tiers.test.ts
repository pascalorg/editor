import { expect, test } from 'bun:test'
import { FrontSide, type Mesh, type Object3D, Vector3 } from 'three'
import { compileGeometryScript } from './compile'
import { countBlocked, type Ray, tierScene } from './visual-lod.testkit'

/** Without automatic tiers, a tier that is a mesh is the one `buildLod` returned. */
const compile = (code: string, inputs?: Record<string, unknown>) =>
  compileGeometryScript({ code, inputs, lodPolicy: 'preserve_thin' })

const meshesOf = (scene: Object3D) => scene.getObjectsByProperty('isMesh', true) as Mesh[]

const FLOOR = {
  polygon: [
    [0, 0],
    [4, 0],
    [4, 1],
    [0, 1],
  ],
  holes: [
    [
      [1, -0.1],
      [2, -0.1],
      [2, 1.1],
      [1, 1.1],
    ],
  ],
}

/** Four 1 m planks side by side; the second lies in the hole. */
const planks = (nested: boolean) => `
  function planks(T, segments) {
    const oak = new T.MeshStandardMaterial({ name: 'slot_oak' })
    const plank = new T.BoxGeometry(1, 0.02, 1, segments, 1, segments)
    const mesh = new T.InstancedMesh(plank, oak, 4)
    for (let i = 0; i < 4; i++)
      mesh.setMatrixAt(i, new T.Matrix4().makeTranslation(i + 0.5, 0.01, 0.5))
    return mesh
  }
  export const build = ({ THREE: T }) => planks(T, 12)
  export const buildLod = ({ THREE: T }) =>
    ${nested ? 'new T.Group().add(planks(T, 1))' : 'planks(T, 1)'}`

const down = (x: number): Ray => [new Vector3(x, 1, 0.4), new Vector3(0, -1, 0)]

for (const nested of [false, true]) {
  test(`${nested ? 'nested' : 'root'} instanced proxies are cut at a floor's hole copy by copy`, async () => {
    const result = await compile(planks(nested), FLOOR)
    for (const tier of ['lod1', 'lod2'] as const) {
      const lod = result.manifest.lods![tier]
      if (lod.kind !== 'mesh') throw new Error(`${tier} fell back to ${JSON.stringify(lod)}`)
      expect(lod.cost).toMatchObject({ drawnTriangles: 36, drawGroups: 1 })
      const scene = await tierScene(result, tier)
      expect(countBlocked(scene, [down(1.2), down(1.8)])).toBe(0)
      expect(countBlocked(scene, [down(0.4), down(2.4), down(3.4)])).toBe(3)
    }
  })
}

for (const side of ['DoubleSide', 'BackSide'] as const) {
  test(`a ${side} proxy has its back face baked in and counted in both tiers`, async () => {
    const result = await compile(`
      const curtain = (T, segments) => new T.Mesh(
        new T.PlaneGeometry(2, 2, segments, segments),
        new T.MeshStandardMaterial({ name: 'slot_cloth', side: T.${side} }),
      )
      export const build = ({ THREE: T }) => curtain(T, 12)
      export const buildLod = ({ THREE: T, level }) => curtain(T, level === 1 ? 2 : 1)`)
    const front: Ray = [new Vector3(0.3, 1.2, 3), new Vector3(0, 0, -1)]
    const back: Ray = [new Vector3(0.3, 1.2, -3), new Vector3(0, 0, 1)]
    const faces = side === 'DoubleSide' ? 2 : 1
    for (const [tier, quads] of [
      ['lod1', 4],
      ['lod2', 1],
    ] as const) {
      const lod = result.manifest.lods![tier]
      if (lod.kind !== 'mesh') throw new Error(`${tier} fell back to ${JSON.stringify(lod)}`)
      expect(lod.cost.drawnTriangles).toBe(quads * 2 * faces)
      const scene = await tierScene(result, tier)
      for (const { material } of meshesOf(scene))
        expect(material).toMatchObject({ side: FrontSide })
      expect([countBlocked(scene, [front]), countBlocked(scene, [back])]).toEqual([faces - 1, 1])
    }
  })
}

test('a proxy whose baked back faces pass its triangle budget is refused', async () => {
  const result = await compile(`
    const curtain = (T, segments) => new T.Mesh(
      new T.PlaneGeometry(2, 2, segments, segments),
      new T.MeshStandardMaterial({ name: 'slot_cloth', side: T.DoubleSide }),
    )
    export const build = ({ THREE: T }) => curtain(T, 12)
    // 32 triangles as authored, 64 once both faces are baked.
    export const buildLod = ({ THREE: T, level }) => level === 2 ? curtain(T, 4) : null`)
  expect(result.manifest.lods!.lod2).toEqual({ kind: 'reuse', level: 1 })
})

for (const side of ['DoubleSide', 'BackSide'] as const) {
  test(`a grouped ${side} material-array mesh has its back face baked and counted in every tier`, async () => {
    const result = await compile(`
      const curtain = (T, segments) => {
        const geometry = new T.PlaneGeometry(2, 2, segments, segments)
        geometry.clearGroups()
        geometry.addGroup(0, geometry.index.count, 0)
        return new T.Mesh(geometry, [new T.MeshStandardMaterial({ name: 'slot_cloth', side: T.${side} })])
      }
      export const build = ({ THREE: T }) => curtain(T, 12)
      export const buildLod = ({ THREE: T, level }) => curtain(T, level === 1 ? 2 : 1)`)
    const front: Ray = [new Vector3(0.3, 1.2, 3), new Vector3(0, 0, -1)]
    const back: Ray = [new Vector3(0.3, 1.2, -3), new Vector3(0, 0, 1)]
    const faces = side === 'DoubleSide' ? 2 : 1
    for (const [tier, quads] of [
      ['lod1', 4],
      ['lod2', 1],
    ] as const) {
      const lod = result.manifest.lods![tier]
      if (lod.kind !== 'mesh') throw new Error(`${tier} fell back to ${JSON.stringify(lod)}`)
      expect(lod.cost.drawnTriangles).toBe(quads * 2 * faces)
      const scene = await tierScene(result, tier)
      for (const { material } of meshesOf(scene))
        expect(material).toMatchObject({ side: FrontSide })
      expect([countBlocked(scene, [front]), countBlocked(scene, [back])]).toEqual([faces - 1, 1])
    }
  })
}

test('a module-scoped shared DoubleSide material keeps its authored side for every buildLod tier', async () => {
  const result = await compile(`
    let shared
    const cloth = (T) => (shared ??= new T.MeshStandardMaterial({ name: 'slot_cloth', side: T.DoubleSide }))
    const curtain = (T, segments) => new T.Mesh(new T.PlaneGeometry(2, 2, segments, segments), cloth(T))
    export const build = ({ THREE: T }) => curtain(T, 20)
    export const buildLod = ({ THREE: T, level }) => curtain(T, level === 1 ? 2 : 1)`)
  expect(result.manifest.triangles).toBe(1600)
  const front: Ray = [new Vector3(0.3, 1.2, 3), new Vector3(0, 0, -1)]
  const back: Ray = [new Vector3(0.3, 1.2, -3), new Vector3(0, 0, 1)]
  for (const [tier, expectedTris] of [
    ['lod1', 16],
    ['lod2', 4],
  ] as const) {
    const lod = result.manifest.lods![tier]
    if (lod.kind !== 'mesh') throw new Error(`${tier} fell back to ${JSON.stringify(lod)}`)
    expect(lod.cost.drawnTriangles).toBe(expectedTris)
    const scene = await tierScene(result, tier)
    expect([countBlocked(scene, [front]), countBlocked(scene, [back])]).toEqual([1, 1])
  }
})

for (const side of ['DoubleSide', 'BackSide'] as const) {
  test(`non-indexed interleaved ${side} geometry reverses winding cleanly across every tier`, async () => {
    const result = await compile(`
      const interleavedCurtain = (T, segments) => {
        const src = new T.PlaneGeometry(2, 2, segments, segments).toNonIndexed()
        const pos = src.getAttribute('position')
        const norm = src.getAttribute('normal')
        const uv = src.getAttribute('uv')
        const data = new Float32Array(pos.count * 8)
        for (let i = 0; i < pos.count; i++) {
          const o = i * 8
          data[o] = pos.getX(i)
          data[o + 1] = pos.getY(i)
          data[o + 2] = pos.getZ(i)
          data[o + 3] = norm.getX(i)
          data[o + 4] = norm.getY(i)
          data[o + 5] = norm.getZ(i)
          data[o + 6] = uv.getX(i)
          data[o + 7] = uv.getY(i)
        }
        const buf = new T.InterleavedBuffer(data, 8)
        const geo = new T.BufferGeometry()
        geo.setAttribute('position', new T.InterleavedBufferAttribute(buf, 3, 0))
        geo.setAttribute('normal', new T.InterleavedBufferAttribute(buf, 3, 3))
        geo.setAttribute('uv', new T.InterleavedBufferAttribute(buf, 2, 6))
        geo.addGroup(0, pos.count, 0)
        return new T.Mesh(geo, [new T.MeshStandardMaterial({ name: 'slot_cloth', side: T.${side} })])
      }
      export const build = ({ THREE: T }) => interleavedCurtain(T, 21)
      export const buildLod = ({ THREE: T, level }) => interleavedCurtain(T, level === 1 ? 3 : 1)`)
    const front: Ray = [new Vector3(0.3, 1.2, 3), new Vector3(0, 0, -1)]
    const back: Ray = [new Vector3(0.3, 1.2, -3), new Vector3(0, 0, 1)]
    const faces = side === 'DoubleSide' ? 2 : 1
    expect(result.manifest.triangles).toBe(21 * 21 * 2 * faces)
    const baseScene = await tierScene(result, 'lod0')
    expect([countBlocked(baseScene, [front]), countBlocked(baseScene, [back])]).toEqual([
      faces - 1,
      1,
    ])
    for (const [tier, segs] of [
      ['lod1', 3],
      ['lod2', 1],
    ] as const) {
      const lod = result.manifest.lods![tier]
      if (lod.kind !== 'mesh') throw new Error(`${tier} fell back to ${JSON.stringify(lod)}`)
      expect(lod.cost.drawnTriangles).toBe(segs * segs * 2 * faces)
      const scene = await tierScene(result, tier)
      expect([countBlocked(scene, [front]), countBlocked(scene, [back])]).toEqual([faces - 1, 1])
    }
  })
}

test('array-material meshes with no drawable groups are dropped so manifest matches GLB', async () => {
  await expect(
    compile(`
      export const build = ({ THREE: T }) =>
        new T.Mesh(new T.PlaneGeometry(2, 2, 21, 21), [new T.MeshStandardMaterial({ name: 'slot_a' })])`),
  ).rejects.toThrow('no visible meshes')

  const result = await compile(`
    export const build = ({ THREE: T }) => {
      const group = new T.Group()
      group.add(new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshStandardMaterial({ name: 'slot_solid' })))
      const empty = new T.Mesh(
        new T.PlaneGeometry(2, 2, 21, 21),
        [new T.MeshStandardMaterial({ name: 'slot_phantom' })],
      )
      const allZero = new T.PlaneGeometry(2, 2, 5, 5)
      allZero.addGroup(0, 0, 0)
      group.add(empty, new T.Mesh(allZero, [new T.MeshStandardMaterial({ name: 'slot_zero' })]))
      return group
    }`)
  expect(result.manifest.triangles).toBe(12)
  const scene = await tierScene(result, 'lod0')
  const glbTris = meshesOf(scene).reduce(
    (sum, m) => sum + (m.geometry.index?.count ?? m.geometry.getAttribute('position').count) / 3,
    0,
  )
  expect(glbTris).toBe(12)
})

test('mixed valid and invalid/zero material groups compact so manifest matches decoded GLB', async () => {
  for (const secondGroup of ['geo.addGroup(3, 3, 5)', 'geo.addGroup(3, 0, 0)']) {
    const result = await compile(`
      export const build = ({ THREE: T }) => {
        const geo = new T.PlaneGeometry(2, 2, 1, 1)
        geo.clearGroups()
        geo.addGroup(0, 3, 0)
        ${secondGroup}
        return new T.Mesh(geo, [new T.MeshStandardMaterial({ name: 'slot_a' })])
      }`)
    expect(result.manifest.triangles).toBe(1)
    const scene = await tierScene(result, 'lod0')
    const glbTris = meshesOf(scene).reduce(
      (sum, m) => sum + (m.geometry.index?.count ?? m.geometry.getAttribute('position').count) / 3,
      0,
    )
    expect(glbTris).toBe(1)
  }
})

test('oversized material group ranges compact to normalized bounds so manifest matches GLB', async () => {
  const result = await compile(`
    export const build = ({ THREE: T }) => {
      const geo = new T.PlaneGeometry(2, 2, 1, 1)
      geo.clearGroups()
      geo.addGroup(0, 3, 0)
      geo.addGroup(3, 6, 0)
      return new T.Mesh(geo, [new T.MeshStandardMaterial({ name: 'slot_a' })])
    }`)
  expect(result.manifest.triangles).toBe(2)
  const scene = await tierScene(result, 'lod0')
  const glbTris = meshesOf(scene).reduce(
    (sum, m) => sum + (m.geometry.index?.count ?? m.geometry.getAttribute('position').count) / 3,
    0,
  )
  expect(glbTris).toBe(2)
})

test('floor-hosted instanced meshes preserve one-element material arrays and drop empty groups', async () => {
  for (const groupSetup of ['', 'geo.addGroup(0, 0, 0)', 'geo.addGroup(0, 6, 4)']) {
    await expect(
      compile(
        `
        export const build = ({ THREE: T }) => {
          const geo = new T.PlaneGeometry(1, 1, 1, 1)
          geo.clearGroups()
          ${groupSetup}
          const mesh = new T.InstancedMesh(geo, [new T.MeshStandardMaterial({ name: 'slot_a' })], 2)
          mesh.setMatrixAt(0, new T.Matrix4().makeTranslation(0.5, 0.01, 0.5))
          mesh.setMatrixAt(1, new T.Matrix4().makeTranslation(2.5, 0.01, 0.5))
          return mesh
        }`,
        FLOOR,
      ),
    ).rejects.toThrow('no visible meshes')
  }
})
