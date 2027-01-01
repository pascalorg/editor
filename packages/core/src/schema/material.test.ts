import { describe, expect, test } from 'bun:test'
import { paintTool } from '../agent-tools/paint'
import { MaterialPresetPayloadSchema, MaterialSchema } from './material'

describe('MaterialSchema', () => {
  describe('preset', () => {
    test('valid preset passes through unchanged', () => {
      const result = MaterialSchema.parse({ preset: 'brick' })
      expect(result.preset).toBe('brick')
    })

    test('every enum preset is accepted', () => {
      const presets = [
        'white',
        'brick',
        'concrete',
        'wood',
        'glass',
        'metal',
        'plaster',
        'tile',
        'marble',
        'custom',
      ] as const
      for (const preset of presets) {
        expect(MaterialSchema.parse({ preset }).preset).toBe(preset)
      }
    })

    test("unknown preset coerces to 'custom' instead of throwing (Sentry MONOREPO-EDITOR-DB)", () => {
      const result = MaterialSchema.parse({ preset: 'stone' })
      expect(result.preset).toBe('custom')
    })

    test("non-string preset coerces to 'custom'", () => {
      const result = MaterialSchema.parse({ preset: 42 })
      expect(result.preset).toBe('custom')
    })

    test('missing preset stays undefined', () => {
      const result = MaterialSchema.parse({})
      expect(result.preset).toBeUndefined()
    })

    test('explicit undefined preset stays undefined', () => {
      const result = MaterialSchema.parse({ preset: undefined })
      expect(result.preset).toBeUndefined()
    })
  })
})

describe('physical material schema', () => {
  test('native paint and library presets retain the same optical parameters and maps', () => {
    const properties = {
      clearcoat: 1,
      clearcoatRoughness: 0.1,
      iridescence: 0.8,
      iridescenceIOR: 1.62,
      iridescenceThicknessMinimum: 180,
      iridescenceThicknessMaximum: 620,
      anisotropy: 0.95,
      anisotropyRotation: -Math.PI,
      sheen: 0.6,
      sheenColor: '#dbbccc',
      sheenRoughness: 0.4,
      ior: 1.52,
      specularIntensity: 0.7,
      specularColor: '#ffeebb',
      transmission: 0.9,
      thickness: 1.3,
      attenuationColor: '#ffaa55',
      attenuationDistance: 1,
      dispersion: 1.2,
    }
    const maps = Object.fromEntries(
      [
        'clearcoat',
        'clearcoatRoughness',
        'iridescence',
        'iridescenceThickness',
        'anisotropy',
        'sheenColor',
        'sheenRoughness',
        'thickness',
      ].map((kind) => [`${kind}Map`, `https://assets.example/${kind}.png`]),
    )
    const native = { properties, texture: { url: 'https://assets.example/base.png', ...maps } }
    expect(paintTool.input.material.parse(native)).toMatchObject(native)
    const preset = { mapProperties: properties, maps }
    expect(MaterialPresetPayloadSchema.parse(preset)).toMatchObject(preset)
    expect(MaterialSchema.parse({ properties: {} }).properties).not.toHaveProperty('clearcoat')
    expect(
      MaterialSchema.safeParse({ texture: { ...native.texture, anisotropyMap: 'file:///private' } })
        .success,
    ).toBe(false)
  })

  test('rejects invalid physical values on both authoring surfaces', () => {
    for (const properties of [
      { ior: 0.99 },
      { iridescenceIOR: 2.334 },
      { clearcoat: -1 },
      { sheen: 1.01 },
      { anisotropy: 2 },
      { specularIntensity: -1 },
      { transmission: 2 },
      { dispersion: 5.1 },
      { thickness: 11 },
      { iridescenceThicknessMaximum: 1401 },
      { iridescenceThicknessMinimum: -1 },
    ]) {
      expect(MaterialSchema.safeParse({ properties }).success).toBe(false)
      expect(
        MaterialPresetPayloadSchema.safeParse({ maps: {}, mapProperties: properties }).success,
      ).toBe(false)
    }
  })
})
