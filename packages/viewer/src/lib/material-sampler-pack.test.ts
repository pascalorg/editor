// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, test } from 'bun:test'
import {
  CompressedTexture,
  DataTexture,
  NoColorSpace,
  RepeatWrapping,
  RGBA_S3TC_DXT5_Format,
  RGBAFormat,
  SRGBColorSpace,
} from 'three'
import { MeshPhysicalNodeMaterial } from 'three/webgpu'
import { packedTexture, prepareSamplerPacks, releaseSamplerPacks } from './material-sampler-pack'

function mask(n: number) {
  const map = new DataTexture(
    new Uint8Array([n, n + 1, n + 2, 255, n + 3, n + 4, n + 5, 255]),
    2,
    1,
  )
  map.wrapS = RepeatWrapping
  map.repeat.set(3, 2)
  map.needsUpdate = true
  return map
}

function fixture() {
  const material = new MeshPhysicalNodeMaterial({
    map: mask(0),
    aoMap: mask(10),
    roughnessMap: mask(20),
    metalnessMap: mask(30),
    clearcoatMap: mask(50),
    clearcoatRoughnessMap: mask(60),
    iridescenceMap: mask(70),
    iridescenceThicknessMap: mask(80),
  })
  return { material, height: mask(40) }
}

test('reads the native scalar channels and preserves placement, linear sampling and the export maps', () => {
  const { material, height } = fixture()
  const original = material.roughnessMap
  const { ormh, tier4 } = prepareSamplerPacks(material, height)
  expect(Array.from(ormh!.image.data!)).toEqual([10, 21, 32, 40, 13, 24, 35, 43])
  expect(Array.from(tier4!.image.data!)).toEqual([50, 61, 70, 81, 53, 64, 73, 84])
  for (const packed of [ormh!, tier4!]) {
    expect(packed.colorSpace).toBe(NoColorSpace)
    expect(packed.format).toBe(RGBAFormat)
    expect(packed.wrapS).toBe(RepeatWrapping)
    expect(packed.matrix.equals(height.matrix)).toBe(true)
  }
  expect(prepareSamplerPacks(material, height).ormh).toBe(ormh)
  expect(material.roughnessMap).toBe(original)
  expect(material.userData).toEqual({})
})

test('compressed blocks, independent UVs, different sampler states and sRGB masks stay separate', () => {
  for (const change of [
    (m: MeshPhysicalNodeMaterial) => {
      m.aoMap = new CompressedTexture([], 2, 1, RGBA_S3TC_DXT5_Format)
    },
    (m: MeshPhysicalNodeMaterial) => {
      m.aoMap!.channel = 1
    },
    (m: MeshPhysicalNodeMaterial) => {
      m.roughnessMap!.repeat.x = 2
    },
    (m: MeshPhysicalNodeMaterial) => {
      m.metalnessMap!.flipY = true
    },
    (m: MeshPhysicalNodeMaterial) => {
      m.metalnessMap!.colorSpace = SRGBColorSpace
    },
    (m: MeshPhysicalNodeMaterial) => {
      m.aoMap = null
    },
  ]) {
    const { material, height } = fixture()
    change(material)
    const result = prepareSamplerPacks(material, height)
    expect(result.ormh).toBeUndefined()
    expect(result.tier4).toBeInstanceOf(DataTexture)
    material.dispose()
  }
})

test('only replaced packs retire and material/source disposal releases each GPU upload once', () => {
  const { material, height } = fixture()
  const first = prepareSamplerPacks(material, height)
  const retired: string[] = []
  first.tier4!.addEventListener('dispose', () => retired.push('tier4'))
  first.ormh!.addEventListener('dispose', () => retired.push('original'))
  height.needsUpdate = true
  const next = prepareSamplerPacks(material, height)
  expect(next.tier4).toBe(first.tier4)
  expect(next.ormh).not.toBe(first.ormh)
  next.ormh!.addEventListener('dispose', () => retired.push('replacement'))
  expect(retired).toEqual(['original'])
  material.clearcoatMap!.dispose()
  expect(packedTexture(material, 'tier4')).toBeUndefined()
  expect(retired).toEqual(['original', 'tier4'])
  material.dispose()
  height.dispose()
  releaseSamplerPacks(material)
  expect(retired).toEqual(['original', 'tier4', 'replacement'])
})

test('changes to UV placement invalidate only incompatible packs without a texture version bump', () => {
  const { material, height } = fixture()
  const first = prepareSamplerPacks(material, height)
  material.roughnessMap!.offset.x = 0.25
  const changed = prepareSamplerPacks(material, height)
  expect(changed.ormh).toBeUndefined()
  expect(changed.tier4).toBe(first.tier4)
  material.roughnessMap!.offset.x = 0
  expect(prepareSamplerPacks(material, height).ormh).not.toBe(first.ormh)
  material.map!.repeat.y = 5
  expect(prepareSamplerPacks(material, height)).toEqual({ ormh: undefined, tier4: undefined })
  material.dispose()
})
