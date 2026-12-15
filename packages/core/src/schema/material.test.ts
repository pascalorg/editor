import { describe, expect, test } from 'bun:test'
import { MaterialSchema } from './material'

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

test('scene PBR maps use the same asset URL validation as the albedo', () => {
  for (const map of ['roughnessMap', 'aoMap', 'metalnessMap', 'displacementMap']) {
    const texture = { url: '/color.ktx2', [map]: '/map.ktx2' }
    expect(MaterialSchema.parse({ texture }).texture).toEqual(texture)
    expect(
      MaterialSchema.safeParse({ texture: { ...texture, [map]: 'file:///map' } }).success,
    ).toBe(false)
  }
})
