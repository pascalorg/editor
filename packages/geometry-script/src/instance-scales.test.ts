import { expect, test } from 'bun:test'
import * as THREE from 'three'
import { runAutoUvPass } from './auto-uv'
import { compileGeometryScript } from './compile'
import { MAX_SCALE_GROUPS } from './instance-scales'
import { tierScene } from './visual-lod.testkit'

const instancedIn = (root: THREE.Object3D) =>
  root.getObjectsByProperty('isInstancedMesh', true) as THREE.InstancedMesh[]

/** Per drawn copy, its world size and the metres one UV unit spans along each edge it can measure. */
function copiesOf(root: THREE.Object3D) {
  root.updateMatrixWorld(true)
  const copies: { height: number; metresPerUv: number[] }[] = []
  for (const mesh of root.getObjectsByProperty('isMesh', true) as THREE.Mesh[]) {
    const { geometry } = mesh
    const position = geometry.getAttribute('position')
    const uv = geometry.getAttribute('uv')
    const at = (i: number) => geometry.index?.getX(i) ?? i
    const instanced = mesh as THREE.InstancedMesh
    for (let copy = 0; copy < (instanced.isInstancedMesh ? instanced.count : 1); copy++) {
      const world = new THREE.Matrix4()
      if (instanced.isInstancedMesh) instanced.getMatrixAt(copy, world)
      world.premultiply(mesh.matrixWorld)
      const box = new THREE.Box3()
      const metresPerUv: number[] = []
      for (let i = 0; i < (geometry.index?.count ?? position.count); i += 3) {
        const [a, b] = [at(i), at(i + 1)]
        const p = new THREE.Vector3().fromBufferAttribute(position, a).applyMatrix4(world)
        const q = new THREE.Vector3().fromBufferAttribute(position, b).applyMatrix4(world)
        box.expandByPoint(p).expandByPoint(q)
        const span = Math.hypot(uv.getX(a) - uv.getX(b), uv.getY(a) - uv.getY(b))
        metresPerUv.push(p.distanceTo(q) / span)
      }
      copies.push({ height: box.max.y - box.min.y, metresPerUv })
    }
  }
  return copies.sort((a, b) => a.height - b.height)
}

const panels = (hook = '', segments = 8) => `
  function panels(T, segments) {
    const panel = new T.BoxGeometry(1, 1, 1, segments, segments, segments).deleteAttribute('uv')
    const mesh = new T.InstancedMesh(panel, new T.MeshStandardMaterial({ name: 'slot_tile' }), 3)
    for (const [i, scale] of [1, 4, 1].entries())
      mesh.setMatrixAt(i, new T.Matrix4().makeScale(scale, scale, scale).setPosition(i * 4, scale / 2, 0))
    return mesh
  }
  export const build = ({ THREE: T }) => panels(T, ${segments})
  ${hook}`

test('copies at 1x and 4x in one InstancedMesh each get UVs in metres, in every tier', async () => {
  const hook = 'export const buildLod = ({ THREE: T, level }) => panels(T, level === 1 ? 2 : 1)'
  const result = await compileGeometryScript({ code: panels(hook), lodPolicy: 'preserve_thin' })
  expect(result.manifest.triangles).toBe(3 * 768)
  for (const tier of ['lod0', 'lod1', 'lod2'] as const) {
    if (tier !== 'lod0') expect(result.manifest.lods![tier].kind).toBe('mesh')
    const scene = await tierScene(result, tier)
    const copies = copiesOf(scene)
    // A far tier is one draw: its copies are baked together.
    if (tier === 'lod2')
      expect(result.manifest.lods!.lod2).toMatchObject({ cost: { drawGroups: 1 } })
    else expect(copies.map(({ height }) => Math.round(height))).toEqual([1, 1, 4])
    for (const { metresPerUv } of copies)
      for (const metres of metresPerUv) expect(metres).toBeCloseTo(1, 4)
  }
})

test('automatic tiers keep the copies of every scale', async () => {
  const result = await compileGeometryScript({ code: panels('', 20), lodPolicy: 'auto' })
  expect(result.manifest.lods!.lod1.kind).toBe('mesh')
  const copies = copiesOf(await tierScene(result, 'lod1'))
  expect(copies.map(({ height }) => Math.round(height))).toEqual([1, 1, 4])
})

test('a split keeps the mesh, its colours and its hidden copies, and a second pass changes nothing', () => {
  const mesh = new THREE.InstancedMesh(
    new THREE.PlaneGeometry().deleteAttribute('uv'),
    new THREE.MeshStandardMaterial(),
    4,
  )
  mesh.name = 'part:tiles'
  const tint = [0xff0000, 0x00ff00, 0x0000ff, 0xffffff]
  for (const [i, scale] of [1, 4, 0, 1].entries()) {
    mesh.setMatrixAt(i, new THREE.Matrix4().makeScale(scale, scale, scale))
    mesh.setColorAt(i, new THREE.Color(tint[i]!))
  }
  const { uuid } = mesh
  expect(runAutoUvPass(mesh)).toMatchObject({ meshesChecked: 1, synthesizedUv0: 2 })
  const drawn = instancedIn(mesh)
  expect(drawn[0]!.uuid).toBe(uuid)
  const colours = drawn.map((part) =>
    Array.from({ length: part.count }, (_, i) => {
      const color = new THREE.Color()
      part.getColorAt(i, color)
      return color.getHex()
    }),
  )
  expect(colours).toEqual([[tint[0]!, tint[3]!, tint[2]!], [tint[1]!]])
  const geometries = drawn.map((part) => part.geometry)
  expect(runAutoUvPass(mesh)).toMatchObject({ synthesizedUv0: 0, healedDegenerateUv0: 0 })
  expect(instancedIn(mesh).map((part) => part.geometry)).toEqual(geometries)
})

test('copies of endlessly varied sizes stay a bounded number of draws near one UV unit per metre', () => {
  const count = 2000
  const mesh = new THREE.InstancedMesh(
    new THREE.PlaneGeometry().deleteAttribute('uv'),
    new THREE.MeshStandardMaterial(),
    count,
  )
  for (let i = 0; i < count; i++) {
    const scale = 0.5 + (1.5 * i) / count
    mesh.setMatrixAt(i, new THREE.Matrix4().makeScale(scale, scale, scale))
  }
  runAutoUvPass(mesh)
  const drawn = instancedIn(mesh)
  expect(drawn.length).toBeLessThanOrEqual(MAX_SCALE_GROUPS)
  expect(drawn.reduce((sum, part) => sum + part.count, 0)).toBe(count)
  for (const { metresPerUv } of copiesOf(mesh))
    for (const metres of metresPerUv) expect(Math.abs(metres - 1)).toBeLessThan(0.11)
})

test('storage-constrained grouping assigns each copy to its closest final representative', () => {
  // 125,000-triangle plane: under the 300k storage cap, auto-UV can keep at most 2 draws.
  const mesh = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(1, 1, 250, 250).deleteAttribute('uv'),
    new THREE.MeshStandardMaterial(),
    3,
  )
  for (const [i, scale] of [1, 1.49, 1.88].entries()) {
    mesh.setMatrixAt(i, new THREE.Matrix4().makeScale(scale, scale, scale).setPosition(i * 4, 0, 0))
  }
  runAutoUvPass(mesh)
  const drawn = instancedIn(mesh)
  expect(drawn.length).toBe(2)
  // Representatives are 1 and 1.88; 1.49 is closer to 1.88 (ratio 1.26) than to 1 (ratio 1.49).
  const copies = copiesOf(mesh)
  expect(copies[0]!.metresPerUv[0]).toBeCloseTo(1, 4)
  expect(copies[1]!.metresPerUv[0]).toBeCloseTo(1.49 / 1.88, 4)
  expect(copies[2]!.metresPerUv[0]).toBeCloseTo(1, 4)
})
