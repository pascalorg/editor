import { expect, test } from 'bun:test'
import { OPTICAL_PBR_PRESET_IDS, resolveOpticalMaterialProperties } from '@pascal-app/core'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { compileGeometryScript, finishBuild } from './compile'
import { createOpticalMaterial, opticalPreset } from './optical-presets'

test('opticalPreset resolves plain properties and createOpticalMaterial binds script overrides', () => {
  const overrides = { color: '#264c67', roughness: 0.79, side: 'double' } as const
  const props = opticalPreset('velvet', overrides)
  expect(props).toEqual(resolveOpticalMaterialProperties('velvet', overrides))
  const velvet = createOpticalMaterial(THREE, 'velvet', { slot: 'seat', ...overrides })
  expect(velvet).toBeInstanceOf(THREE.MeshPhysicalMaterial)
  expect(velvet.name).toBe('slot_seat')
  expect(velvet.side).toBe(THREE.DoubleSide)
  expect(velvet.roughness).toBe(0.79)
  expect(velvet.color.getHexString()).toBe('264c67')
  expect(velvet.sheenColor).toBeInstanceOf(THREE.Color)
  expect(`#${velvet.sheenColor.getHexString()}`).toBe(props.sheenColor!)
  expect(velvet.sheen).toBe(0.9)
  const trim = createOpticalMaterial(THREE, 'brushed_metal', {
    anisotropyRotation: Math.PI / 3,
    color: '#b08d57',
  })
  expect(trim.anisotropyRotation).toBe(Math.PI / 3)
  expect(trim.color.getHexString()).toBe('b08d57')
  expect(trim.name).toBe('')
})

for (const id of OPTICAL_PBR_PRESET_IDS) {
  test(`${id} retains its optical properties through GLTFExporter and GLTFLoader`, async () => {
    const material = createOpticalMaterial(THREE, id, { slot: id })
    const { color, sheenColor, sheen, side, ...scalars } = opticalPreset(id)
    expect(material).toBeInstanceOf(THREE.MeshPhysicalMaterial)
    expect(material.side).toBe(THREE.FrontSide)
    expect(side).toBe('front')
    expect(material.sheen).toBe(sheen ?? 0)
    expect(material).toMatchObject(scalars)

    // Use the compiler's GLTFExporter path, including its headless FileReader.
    const { glb } = await finishBuild({
      built: new THREE.Mesh(new THREE.BoxGeometry(), material),
      mount: 'floor',
      specs: [],
      params: {},
      code: '',
      language: 'three',
    })
    const { scene } = await new GLTFLoader().parseAsync(glb, '')
    const mesh = scene.getObjectByProperty('isMesh', true)
    if (!(mesh instanceof THREE.Mesh)) throw new Error('Missing exported mesh')
    const loaded = mesh.material
    expect(loaded).toBeInstanceOf(THREE.MeshPhysicalMaterial)
    expect(loaded.name).toBe(`slot_${id}`)
    expect(`#${loaded.color.getHexString()}`).toBe(color)
    expect(loaded).toMatchObject(scalars)
    if (sheenColor) {
      // glTF records sheen colour and roughness, with no separate strength scalar.
      expect(loaded.sheen).toBe(1)
      expect(`#${loaded.sheenColor.getHexString()}`).toBe(sheenColor)
    }
  })
}

test('geometry scripts can invoke lib.createOpticalMaterial directly with auto-UV healing', async () => {
  const result = await compileGeometryScript({
    code: `export default function build({ THREE, lib }) {
      const g = new THREE.Group()
      const geom = new THREE.BoxGeometry(1.2, 2.4, 0.08)
      geom.deleteAttribute('uv')
      const mat = lib.createOpticalMaterial(THREE, 'velvet', { slot: 'drapery', color: '#7a1f2b' })
      g.add(new THREE.Mesh(geom, mat))
      return g
    }`,
  })
  expect(result.manifest.uv).toMatchObject({
    missingTexcoord0: 0,
    missingAoTexcoord: 0,
    missingUv2Slots: [],
  })
  expect(result.diagnostics).toEqual([])
  const { scene } = await new GLTFLoader().parseAsync(result.glb, '')
  const mesh = scene.getObjectByProperty('isMesh', true) as THREE.Mesh
  const mat = mesh.material as THREE.MeshPhysicalMaterial
  expect(mat.name).toBe('slot_drapery')
  expect(mat.sheen).toBe(1)
  expect(mat.sheenRoughness).toBe(0.45)
  expect(mat.sheenColor.getHex()).not.toBe(0)
})
