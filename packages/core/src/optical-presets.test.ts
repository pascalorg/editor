import { expect, test } from 'bun:test'
import {
  getOpticalPbrPreset,
  isOpticalPbrPresetId,
  linearColor,
  MaterialProperties,
  OPTICAL_PBR_PRESET_IDS,
  OPTICAL_PBR_PRESETS,
  resolveOpticalMaterialProperties,
} from './index'

function linearLuminance(hex: string): number | null {
  try {
    const [r, g, b] = linearColor(hex)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  } catch {
    return null
  }
}

test('the public registry contains exactly four schema-valid, physically bounded finishes', () => {
  expect(OPTICAL_PBR_PRESET_IDS).toEqual(['velvet', 'brushed_metal', 'polished_marble', 'nacre'])
  expect(Object.keys(OPTICAL_PBR_PRESETS)).toEqual([...OPTICAL_PBR_PRESET_IDS])
  for (const id of OPTICAL_PBR_PRESET_IDS) {
    expect(isOpticalPbrPresetId(id)).toBe(true)
    const preset = getOpticalPbrPreset(id)
    expect(preset).toBe(OPTICAL_PBR_PRESETS[id])
    expect(preset.id).toBe(id)
    const props = resolveOpticalMaterialProperties(id)
    expect(MaterialProperties.parse(props)).toEqual(preset.properties)
    expect(props.metalness < 0.28 || props.metalness > 0.78).toBe(true)
    if (props.metalness < 0.28) {
      const luminance = linearLuminance(props.color)!
      expect(luminance).toBeGreaterThanOrEqual(0.015)
      expect(luminance).toBeLessThanOrEqual(0.9)
    }
    expect(props.roughness).toBeGreaterThanOrEqual(0.04)
    expect(props.roughness).toBeLessThanOrEqual(1)
  }
  for (const value of ['metal', 'Velvet', '__proto__', 'toString']) {
    expect(isOpticalPbrPresetId(value)).toBe(false)
  }
})

test('velvet lifts the pile tint with the fabric and respects an explicit sheen colour', () => {
  const velvet = resolveOpticalMaterialProperties('velvet')
  expect(velvet).toMatchObject({
    color: '#5b2c36',
    roughness: 0.85,
    metalness: 0,
    sheen: 0.9,
    sheenColor: '#a86a76',
    sheenRoughness: 0.45,
    ior: 1.5,
    specularIntensity: 0.25,
  })
  const blue = resolveOpticalMaterialProperties('velvet', { color: '#234577' })
  const [r, g, b] = linearColor(blue.sheenColor!)
  expect(b).toBeGreaterThan(g)
  expect(g).toBeGreaterThan(r)
  expect(linearLuminance(blue.sheenColor)!).toBeGreaterThan(linearLuminance(blue.color)!)
  expect(blue.sheen).toBeGreaterThanOrEqual(0.8)
  expect(blue.sheenRoughness).toBeGreaterThanOrEqual(0.3)
  expect(blue.roughness).toBeGreaterThanOrEqual(0.75)
  for (const color of ['#000', '#000000', 'black']) {
    const dark = resolveOpticalMaterialProperties('velvet', { color })
    expect(linearLuminance(dark.sheenColor)!).toBeGreaterThan(0)
  }
  expect(resolveOpticalMaterialProperties('velvet', { sheenColor: undefined })).toEqual(velvet)
  const custom = { color: '#345', sheenColor: '#b0c1dd' }
  expect(resolveOpticalMaterialProperties('velvet', custom)).toMatchObject(custom)
  expect(resolveOpticalMaterialProperties('velvet')).toEqual(velvet)
})

test('brushed alloy stays anisotropic and conductive under metal tints', () => {
  expect(resolveOpticalMaterialProperties('brushed_metal')).toMatchObject({
    color: '#b8bcc0',
    metalness: 0.95,
    roughness: 0.28,
    anisotropy: 0.75,
    anisotropyRotation: 0,
    ior: 1.5,
  })
  for (const color of ['#b08d57', '#87573c', '#d2bd97']) {
    const alloy = resolveOpticalMaterialProperties('brushed_metal', { color })
    expect(alloy.color).toBe(color)
    expect(alloy.metalness).toBeGreaterThanOrEqual(0.85)
    expect(alloy.anisotropy).toBeGreaterThanOrEqual(0.5)
    expect(alloy.roughness).toBeLessThanOrEqual(0.5)
  }
})

test('marble has a polished coat and nacre has a bounded iridescent film', () => {
  expect(resolveOpticalMaterialProperties('polished_marble')).toMatchObject({
    color: '#dcd7ce',
    roughness: 0.16,
    metalness: 0,
    clearcoat: 0.65,
    clearcoatRoughness: 0.08,
    ior: 1.54,
    specularIntensity: 0.6,
  })
  expect(resolveOpticalMaterialProperties('nacre')).toMatchObject({
    color: '#e4dfd6',
    roughness: 0.22,
    metalness: 0,
    iridescence: 0.88,
    iridescenceIOR: 1.38,
    iridescenceThicknessMinimum: 240,
    iridescenceThicknessMaximum: 520,
    clearcoat: 0.45,
    clearcoatRoughness: 0.12,
    ior: 1.53,
  })
  expect(() => resolveOpticalMaterialProperties('nacre', { iridescence: 2 })).toThrow()
  expect(() =>
    resolveOpticalMaterialProperties('nacre', { iridescenceThicknessMinimum: 600 }),
  ).toThrow()
})
