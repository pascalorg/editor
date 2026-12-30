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
