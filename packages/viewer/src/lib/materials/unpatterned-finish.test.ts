// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import {
  getCatalogMaterialById,
  MATERIAL_CATALOG,
  MaterialProperties,
  toLibraryMaterialRef,
} from '@pascal-app/core'
import {
  BackSide,
  DataTexture,
  LinearMipmapLinearFilter,
  PlaneGeometry,
  RepeatWrapping,
  Texture,
} from 'three'
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { drawMaterials } from '../__tests__/recorded-materials'
import { installDaylightMaterialHooks } from '../daylight/material-hooks'
import { setDaylightRenderer } from '../daylight/runtime'
import { ensureKtx2Support, ktx2Loader, resetKtx2SupportForTests } from '../ktx2-loader'
import {
  applyMaterialPresetToMaterials,
  clearMaterialCache,
  createMaterial,
  createMaterialFromPreset,
  createMaterialFromPresetRef,
  materialMapsSettled,
} from '../materials'
import { dryFinish, hasWideUvSpan } from './anti-tiling'
import { isUnpatterned } from './unpatterned-finish'

/** Every finish of the catalogue that may be shifted, and no other. */
const SHIFTED = [
  'concrete-asphalt024a',
  'concrete-concrete006',
  'concrete-concrete014',
  'concrete-concrete034',
  'concrete-plaster',
  'concrete-plaster001',
  'concrete-plaster004',
  'concrete-polished',
  'concrete-raw',
  'concrete-stucco',
  'flooring-granite002a',
  'flooring-grass005',
  'flooring-grass008',
  'flooring-gravel020',
  'flooring-gravel023',
  'flooring-gravel031',
  'flooring-greenlabradorite',
  'flooring-greenquartzitea',
  'flooring-ground048',
  'flooring-ground066',
  'flooring-marble002',
  'flooring-marble007',
  'flooring-marble016',
  'flooring-marble023',
  'flooring-moss002',
  'flooring-snow006',
  'flooring-statuarettowhite',
  'flooring-woodchips001',
]

const SIZE = { width: 512, height: 256 }
const image = () => {
  const texture = new Texture({ complete: true, ...SIZE } as never)
  texture.needsUpdate = true
  return texture
}
const wide = new PlaneGeometry()
wide.setAttribute('uv', wide.getAttribute('uv').clone())
for (let i = 0; i < 4; i++)
  wide.getAttribute('uv').setXY(i, wide.getAttribute('uv').getX(i) * 40, 0)

const spies: { mockRestore(): void }[] = []
beforeAll(() => {
  const loader = ktx2Loader as unknown as { detectSupport(renderer: unknown): void }
  spies.push(
    spyOn(loader, 'detectSupport').mockImplementation(() => {}),
    spyOn(KTX2Loader.prototype, 'load').mockImplementation((_url, onLoad) => {
      queueMicrotask(() => onLoad(image() as never))
    }),
  )
  resetKtx2SupportForTests()
  ensureKtx2Support({})
})
afterEach(() => clearMaterialCache())
afterAll(() => {
  for (const spy of spies) spy.mockRestore()
  resetKtx2SupportForTests()
})

const settled = async (materials: MeshStandardNodeMaterial[]) => {
  for (let i = 0; i < 200 && !materials.every(materialMapsSettled); i++) await Bun.sleep(5)
  expect(materials.every(materialMapsSettled)).toBe(true)
  return materials
}
const worn = (id: string) => {
  const material = createMaterialFromPresetRef(toLibraryMaterialRef(id))
  if (!material) throw new Error(`No finish ${id} in the catalogue`)
  return material as MeshStandardNodeMaterial
}
const isShifted = (material: MeshStandardNodeMaterial) => {
  const finish = dryFinish(material)
  return !!finish && finish.mode !== 'off'
}

test('of the whole catalogue, only the finishes without a pattern are shifted', async () => {
  const materials = MATERIAL_CATALOG.map(({ id }) => worn(id))
  const ids = (holds: (material: MeshStandardNodeMaterial) => boolean) =>
    MATERIAL_CATALOG.filter((_, i) => holds(materials[i]!))
      .map(({ id }) => id)
      .sort()
  // No other one splits a batch, not even while its maps are on their way.
  expect(materials.some((material) => !materialMapsSettled(material))).toBe(true)
  expect(ids((material) => hasWideUvSpan(wide, material))).toEqual(SHIFTED)
  await settled(materials)
  expect(ids(isShifted)).toEqual(SHIFTED)
  expect(ids((material) => hasWideUvSpan(wide, material))).toEqual(SHIFTED)
})

test('a copy, and a preset turned to another side, stay the finish they are of', async () => {
  const { preset } = getCatalogMaterialById('concrete-plaster')!
  const ceiling = createMaterialFromPreset({
    ...preset,
    mapProperties: { ...preset.mapProperties, side: BackSide },
  }) as MeshStandardNodeMaterial
  await settled([ceiling])
  expect(isShifted(ceiling)).toBe(true)
  expect(isShifted(ceiling.clone())).toBe(true)
})

test('a finish is forgotten with its preset, its relief or its picture', async () => {
  const { preset } = getCatalogMaterialById('concrete-plaster')!
  const tiles = getCatalogMaterialById('concrete-plate')!.preset
  const relief = createMaterialFromPreset({
    ...preset,
    maps: { ...preset.maps, normalMap: tiles.maps.normalMap },
  }) as MeshStandardNodeMaterial
  const repainted = worn('concrete-plaster').clone()
  const other = worn('concrete-plaster').clone()
  await settled([relief, worn('concrete-plaster')])
  applyMaterialPresetToMaterials(repainted, tiles)
  other.map = image()
  await settled([repainted])
  for (const material of [relief, repainted, other]) expect(isUnpatterned(material)).toBe(false)
})

test('any other surface draws the shader it has without anti-tiling', async () => {
  const picture = getCatalogMaterialById('concrete-plaster')!.preset.maps.albedoMap!
  const custom = createMaterial({
    preset: 'custom',
    texture: { url: `https://cdn.test${picture}`, repeat: [4, 4] },
    properties: MaterialProperties.parse({ color: '#ffffff' }),
  }) as MeshStandardNodeMaterial
  const made = new DataTexture(new Uint8Array(4).fill(128), 1, 1)
  made.wrapS = made.wrapT = RepeatWrapping
  made.minFilter = LinearMipmapLinearFilter
  made.generateMipmaps = true
  made.needsUpdate = true
  // As a file names it, or a script: a word is no proof of what the picture shows.
  const named = (name: string, map: Texture) => new MeshStandardNodeMaterial({ map, name })
  const stone = image()
  stone.wrapS = stone.wrapT = RepeatWrapping
  const plain = await settled([
    worn('concrete-drywall'),
    worn('flooring-tiles3'),
    worn('flooring-agedbrick'),
    custom,
    named('concrete', made),
    named('stone plaster soil', stone),
  ])
  const shifted = worn('concrete-plaster')
  await settled([shifted])
  const off = plain.map((material) => {
    const copy = material.clone()
    copy.userData.antiTiling = 'off'
    return copy
  })
  installDaylightMaterialHooks()
  const view = await drawMaterials([...plain, ...off, shifted], wide, SIZE, (renderer) =>
    setDaylightRenderer(renderer, true),
  )
  setDaylightRenderer(view.renderer, false)
  const shaders = view.meshes.map((mesh) => view.fragmentOf(mesh))
  expect(shaders.pop()).toContain('textureSampleGrad')
  for (const [i, material] of plain.entries()) {
    expect(shaders[i]).toBe(shaders[i + plain.length]!)
    expect(shaders[i]).not.toContain('textureSampleGrad')
    expect(hasWideUvSpan(wide, material)).toBe(false)
  }
})
