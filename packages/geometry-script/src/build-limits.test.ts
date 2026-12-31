import { expect, test } from 'bun:test'
import * as THREE from 'three'
import { compileAssetPipeline, compileGeometryScript, runAutoLodPass } from './index'
import { loadScene } from './visual-lod.testkit'

const boxes = (count: number, emissive: number) => {
  const group = new THREE.Group()
  const material = new THREE.MeshStandardMaterial({ name: 'slot_lamp', emissive })
  for (let i = 0; i < count; i++) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1 + i * 1e-3, 1, 1, 6, 6, 6), material)
    mesh.position.x = i * 1.3
    group.add(mesh)
  }
  return group
}

// A 64-mesh and a 16-emissive cap used to reject these assets, or drop their mid tier without a word.
test.each([
  ['155 meshes', 155, 0x000000],
  ['56 emissive meshes', 56, 0xff8800],
])('an imported asset with %s passes the pipeline', async (_, count, emissive) => {
  const source = boxes(count, emissive)
  const built = await compileAssetPipeline(source)
  const exported = (await loadScene(built.glb)).getObjectsByProperty('isMesh', true)
  expect(exported).toHaveLength(count)
  expect(await runAutoLodPass(source, built.glb)).not.toBeNull()
})

test.each([
  ['70 meshes', 70, '0x000000'],
  ['20 emissive meshes', 20, '0xff8800'],
])('a script with %s keeps its generated LOD1', async (_, count, emissive) => {
  const { manifest } = await compileGeometryScript({
    code: `export function build({ THREE: T }) {
      const g = new T.Group(), m = new T.MeshStandardMaterial({ name: 'slot_lamp', emissive: ${emissive} })
      for (let i = 0; i < ${count}; i++) {
        const mesh = new T.Mesh(new T.BoxGeometry(1 + i * 1e-3, 1, 1, 6, 6, 6), m)
        mesh.name = 'part:p' + i; mesh.position.x = i * 1.3; g.add(mesh)
      }
      return g
    }`,
  })
  expect(manifest.lods?.lod1.kind).toBe('mesh')
})

const unnamed = (colors: string) => `export function build({ THREE: T }) {
  const g = new T.Group(), colors = ${colors}
  colors.forEach((color, i) => {
    const mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial({ color }))
    mesh.position.x = i * 2; g.add(mesh)
  })
  return g
}`

test('equal unnamed materials keep one numbered slot each, so saved overrides still land', async () => {
  const { manifest } = await compileGeometryScript({ code: unnamed(`['red', 'red', 'blue']`) })
  expect(manifest.slots.map((slot) => [slot.id, slot.color])).toEqual([
    ['material_1', '#ff0000'],
    ['material_2', '#ff0000'],
    ['material_3', '#0000ff'],
  ])
})

test('equal unnamed materials share a slot when they would exceed the material limit', async () => {
  const { manifest } = await compileGeometryScript({ code: unnamed(`Array(40).fill('red')`) })
  expect(manifest.slots).toHaveLength(1)
})
