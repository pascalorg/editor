import { describe, expect, test } from 'bun:test'
import {
  isOpticalPbrPresetId,
  linearColor,
  MaterialProperties,
  OPTICAL_PBR_PRESET_IDS,
  OpticalMaterialProperties,
  resolveOpticalMaterialProperties,
} from './index'

const luminance = (color: string) => {
  const [r, g, b] = linearColor(color)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

describe('optical finishes', () => {
  test.each([...OPTICAL_PBR_PRESET_IDS])('%s is schema-valid and physically plausible', (id) => {
    const props = resolveOpticalMaterialProperties(id)
    expect(OpticalMaterialProperties.parse(props)).toEqual(props)
    // Nothing between a dielectric and a conductor; a dielectric is neither coal-black nor whiter than chalk.
    expect(props.metalness < 0.28 || props.metalness > 0.78).toBe(true)
    if (props.metalness < 0.28) {
      expect(luminance(props.color)).toBeGreaterThanOrEqual(0.015)
      expect(luminance(props.color)).toBeLessThanOrEqual(0.9)
    }
  })

  test('only the four preset ids are accepted, prototype keys included', () => {
    expect([...OPTICAL_PBR_PRESET_IDS].sort()).toEqual([
      'brushed_metal',
      'nacre',
      'polished_marble',
      'velvet',
    ])
    expect(OPTICAL_PBR_PRESET_IDS.every(isOpticalPbrPresetId)).toBe(true)
    for (const value of ['metal', 'Velvet', '__proto__', 'toString']) {
      expect(isOpticalPbrPresetId(value)).toBe(false)
    }
  })

  test('the stored material schema gains no optical field', () => {
    const stored = MaterialProperties.parse(resolveOpticalMaterialProperties('velvet'))
    expect(Object.keys(stored).sort()).toEqual([
      'color',
      'metalness',
      'opacity',
      'roughness',
      'side',
      'transparent',
    ])
  })
})

test('velvet lifts the pile tint with the fabric and respects an explicit sheen colour', () => {
  const velvet = resolveOpticalMaterialProperties('velvet')
  const blue = resolveOpticalMaterialProperties('velvet', { color: '#234577' })
  const [r, g, b] = linearColor(blue.sheenColor!)
  expect(b).toBeGreaterThan(g)
  expect(g).toBeGreaterThan(r)
  expect(luminance(blue.sheenColor!)).toBeGreaterThan(luminance(blue.color))
  for (const color of ['#000', '#000000', 'black']) {
    const dark = resolveOpticalMaterialProperties('velvet', { color })
    expect(luminance(dark.sheenColor!)).toBeGreaterThan(0)
  }
  expect(resolveOpticalMaterialProperties('velvet', { sheenColor: undefined })).toEqual(velvet)
  const custom = { color: '#345', sheenColor: '#b0c1dd' }
  expect(resolveOpticalMaterialProperties('velvet', custom)).toMatchObject(custom)
  // Overrides never leak into the shared preset.
  expect(resolveOpticalMaterialProperties('velvet')).toEqual(velvet)
  expect(() => resolveOpticalMaterialProperties('velvet', { color: 'navy' })).toThrow('sheenColor')
})

test('a tinted alloy stays an anisotropic conductor', () => {
  for (const color of ['#b08d57', '#87573c', '#d2bd97']) {
    const alloy = resolveOpticalMaterialProperties('brushed_metal', { color })
    expect(alloy.color).toBe(color)
    expect(alloy.metalness).toBeGreaterThanOrEqual(0.85)
    expect(alloy.anisotropy).toBeGreaterThan(0)
  }
})

test('overrides outside the physical range or an inverted film thickness are refused', () => {
  expect(() => resolveOpticalMaterialProperties('nacre', { iridescence: 2 })).toThrow()
  expect(() =>
    resolveOpticalMaterialProperties('nacre', { iridescenceThicknessMinimum: 600 }),
  ).toThrow('minimum exceeds maximum')
})
