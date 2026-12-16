import { describe, expect, test } from 'bun:test'
import {
  getCatalogMaterialById,
  getLibraryMaterialIdFromRef,
  getMaterialPresetByRef,
  getMaterialSwatch,
  getMaterialsForCategory,
  getSceneMaterialIdFromRef,
  linearColor,
  MATERIAL_CATALOG,
  MaterialPresetPayloadSchema,
  type Rgb,
} from './index'

describe('material references', () => {
  test('rejects malformed runtime values instead of calling string methods', () => {
    const malformedRefs: unknown[] = [42, true, {}, []]

    for (const ref of malformedRefs) {
      expect(getLibraryMaterialIdFromRef(ref as string)).toBeNull()
      expect(getSceneMaterialIdFromRef(ref as string)).toBeNull()
    }
  })
})

describe('siding', () => {
  test('shares complete metre-scale lap and batten profiles across the 18 painted finishes', () => {
    const siding = getMaterialsForCategory('siding').filter((item) =>
      /^siding-(lap|batten|vinyl)-/.test(item.id),
    )
    expect(siding).toHaveLength(18)
    for (const item of siding) {
      const profile = item.id.includes('batten') || item.id.includes('vertical') ? 'batten' : 'lap'
      expect(item.preset.maps).toEqual({
        albedoMap: `/material/siding/${profile}_basecolor_512.ktx2`,
        normalMap: `/material/siding/${profile}_normal_512.ktx2`,
        roughnessMap: `/material/siding/${profile}_roughness_512.ktx2`,
        aoMap: `/material/siding/${profile}_ao_512.ktx2`,
      })
      expect(item.preset.mapProperties.repeatX).toBe(1)
      expect(item.preset.mapProperties.repeatY).toBe(1)
      expect(item.preset.mapProperties.flipY).toBe(false)
      expect(getMaterialSwatch(item).imageUrl).toBe(item.previewThumbnailUrl!)
      expect(getMaterialSwatch(item).tinted).toBe(true)
    }
  })

  test('has its own category, apart from wood, under the ids scenes already reference', () => {
    const siding = getMaterialsForCategory('siding').map((item) => item.id)
    for (const id of ['siding-lap-white', 'siding-lap-cedar', 'siding-batten-charcoal']) {
      expect(siding).toContain(id)
      expect(getCatalogMaterialById(id)?.category).toBe('siding')
    }
    expect(siding).toContain('siding-vinyl-white')
    expect(getMaterialsForCategory('wood').some((item) => item.id.startsWith('siding-'))).toBe(
      false,
    )
  })

  test('a siding swatch is its profile texture tinted by its colour, not a flat chip', () => {
    const navy = getCatalogMaterialById('siding-lap-navy')!
    expect(getMaterialSwatch(navy)).toEqual({
      color: navy.preset.mapProperties.color,
      imageUrl: navy.previewThumbnailUrl!,
      tinted: true,
    })
    const batten = getMaterialSwatch(getCatalogMaterialById('siding-batten-olive')!)
    expect(batten.imageUrl).toContain('batten')
  })

  test('a thumbnail multiplies the material tint instead of its representative preview colour', () => {
    const navy = getCatalogMaterialById('siding-lap-navy')!
    const item = {
      ...navy,
      previewThumbnailUrl: '/material/siding/lap_thumb.webp',
      previewColor: '#eeeeee',
    }
    expect(getMaterialSwatch(item)).toEqual({
      color: navy.preset.mapProperties.color,
      imageUrl: item.previewThumbnailUrl,
      tinted: true,
    })
  })

  test('a white-tinted thumbnail shows as is, and a flat colour shows its own render untinted', () => {
    const wood = getCatalogMaterialById('wood-finewood27')!
    expect(getMaterialSwatch(wood)).toEqual({
      color: wood.previewColor!,
      imageUrl: wood.previewThumbnailUrl!,
      tinted: false,
    })
    const navy = getCatalogMaterialById('preset-navy')!
    expect(getMaterialSwatch(navy)).toEqual({
      color: navy.previewColor!,
      imageUrl: navy.previewThumbnailUrl!,
      tinted: false,
    })
  })
})

describe('textured catalog materials', () => {
  test('library:roof-terracottatiles has warm, opaque tile albedo and a matching swatch', () => {
    const tile = getCatalogMaterialById('roof-terracottatiles')!
    const { maps, mapProperties } = getMaterialPresetByRef('library:roof-terracottatiles')!
    const expectTerracotta = ([red, green, blue]: Rgb) => {
      expect(red - blue).toBeGreaterThan(0.1)
      expect(red).toBeGreaterThan(green * 2)
      expect(green).toBeGreaterThan(blue * 1.5)
    }
    const preview = linearColor(tile.previewColor!)
    expectTerracotta(preview)
    expect(MaterialPresetPayloadSchema.parse(tile.preset)).toEqual(tile.preset)
    expect(mapProperties).toMatchObject({ transparent: false, opacity: 1 })
    expect(mapProperties.metalness).toBeLessThanOrEqual(0.1)
    expect(maps.alphaMap).toBeUndefined()

    // Measured mean sRGB of the clay KTX2. The shader multiplies in linear space.
    const clay = getCatalogMaterialById('roof-claytiles')!
    expect(maps).toEqual(clay.preset.maps)
    expect(maps.albedoMap).toEndWith('/roof_tiles_clay_basecolor_512.ktx2')
    const [r, g, b] = linearColor('#765341')
    const [tr, tg, tb] = linearColor(mapProperties.color)
    const albedo: Rgb = [r * tr, g * tg, b * tb]
    expectTerracotta(albedo)
    for (const [i, channel] of albedo.entries()) expect(channel).toBeCloseTo(preview[i]!, 2)
    expect(getMaterialSwatch(tile)).toEqual({
      color: mapProperties.color,
      imageUrl: clay.previewThumbnailUrl!,
      tinted: true,
    })
  })

  test('uses compressed maps with browser-readable thumbnails in stored orientation', () => {
    for (const item of MATERIAL_CATALOG) {
      const maps = Object.values(item.preset.maps).filter(Boolean)
      if (maps.length === 0) continue
      for (const map of maps) expect(map).toMatch(/\.ktx2$/)
      expect(item.previewThumbnailUrl).toMatch(/_thumb\.webp$/)
      expect(item.preset.mapProperties.flipY).toBe(false)
    }
  })
})

for (const [id, color, roughness, metalness, opacity] of [
  ['metal-black', '#1f1f1f', 0.55, 0.5, 1],
  ['metal-bronze', '#4a3a2a', 0.45, 0.7, 1],
  ['preset-glass-frosted', '#e8edf0', 0.6, 0, 0.6],
  ['preset-glass-tinted', '#6f8a99', 0.1, 0, 0.45],
] as const) {
  test(`${id} is a map-free FrontSide finish with the specified PBR values`, () => {
    const material = getCatalogMaterialById(id)!
    expect(material.preset.maps).toEqual({})
    expect(material.preset.mapProperties).toMatchObject({
      color,
      roughness,
      metalness,
      opacity,
      side: 0,
      transparent: opacity < 1,
    })
    expect(material.preset.mapProperties).not.toHaveProperty('transmission')
  })
}
