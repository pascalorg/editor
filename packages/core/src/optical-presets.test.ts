import { expect, test } from 'bun:test'
import { linearLuminance, roomPbrCheckIssues } from './agent-operations/room-pbr-checks'
import {
  getOpticalPbrPreset,
  ItemNode,
  isOpticalPbrPresetId,
  linearColor,
  MaterialProperties,
  OPTICAL_PBR_PRESET_IDS,
  resolveOpticalMaterialProperties,
  SceneMaterial,
} from './index'

function audit(properties: MaterialProperties, slot: string) {
  const item = ItemNode.parse({
    id: 'item_sample',
    asset: {
      id: 'sample',
      name: 'Sample',
      category: 'furniture',
      src: '/sample.glb',
      thumbnail: '',
    },
    slots: { [slot]: 'scene:mat_sample' },
    source: {
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: 'b'.repeat(64),
      manifest: {
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        triangles: 12,
        slots: [{ id: slot }],
      },
    },
  })
  const mat = SceneMaterial.parse({ id: 'mat_sample', name: slot, material: { properties } })
  return roomPbrCheckIssues({ [item.id]: item }, { materials: { [mat.id]: mat } }).map(
    (issue) => issue.type,
  )
}

test('every preset is schema-valid and physically bounded, and only their ids are presets', () => {
  for (const id of OPTICAL_PBR_PRESET_IDS) {
    expect(isOpticalPbrPresetId(id)).toBe(true)
    expect(getOpticalPbrPreset(id).id).toBe(id)
    const props = resolveOpticalMaterialProperties(id)
    expect(MaterialProperties.parse(props)).toEqual(props)
    expect(props.metalness < 0.28 || props.metalness > 0.78).toBe(true)
    if (props.metalness < 0.28) {
      const luminance = linearLuminance(props.color)!
      expect(luminance).toBeGreaterThanOrEqual(0.015)
      expect(luminance).toBeLessThanOrEqual(0.9)
    }
    expect(audit(props, id)).toEqual([])
  }
  for (const value of ['metal', 'Velvet', '__proto__', 'toString']) {
    expect(isOpticalPbrPresetId(value)).toBe(false)
  }
})

test('velvet lifts the pile tint with the fabric and respects an explicit sheen colour', () => {
  const velvet = resolveOpticalMaterialProperties('velvet')
  const blue = resolveOpticalMaterialProperties('velvet', { color: '#234577' })
  const [r, g, b] = linearColor(blue.sheenColor!)
  expect(b).toBeGreaterThan(g)
  expect(g).toBeGreaterThan(r)
  expect(linearLuminance(blue.sheenColor)!).toBeGreaterThan(linearLuminance(blue.color)!)
  expect(audit(blue, 'upholstery')).toEqual([])
  expect(audit({ ...blue, sheenColor: '#000000' }, 'upholstery')).toContain(
    'script_textile_missing_sheen',
  )
  for (const color of ['#000', '#000000', 'black']) {
    const dark = resolveOpticalMaterialProperties('velvet', { color })
    expect(linearLuminance(dark.sheenColor)!).toBeGreaterThan(0)
  }
  expect(resolveOpticalMaterialProperties('velvet', { sheenColor: undefined })).toEqual(velvet)
  const custom = { color: '#345', sheenColor: '#b0c1dd' }
  expect(resolveOpticalMaterialProperties('velvet', custom)).toMatchObject(custom)
  expect(resolveOpticalMaterialProperties('velvet')).toEqual(velvet)
  expect(() => resolveOpticalMaterialProperties('velvet', { color: 'navy' })).toThrow('sheenColor')
})

test('brushed alloy stays anisotropic and conductive under metal tints', () => {
  for (const color of ['#b08d57', '#87573c', '#d2bd97']) {
    const alloy = resolveOpticalMaterialProperties('brushed_metal', { color })
    expect(alloy.color).toBe(color)
    expect(alloy.metalness).toBeGreaterThanOrEqual(0.85)
    expect(alloy.anisotropy).toBeGreaterThan(0)
    expect(audit(alloy, 'trim')).toEqual([])
  }
})

test('an override outside the schema or the film bounds is refused', () => {
  expect(() => resolveOpticalMaterialProperties('nacre', { iridescence: 2 })).toThrow()
  expect(() =>
    resolveOpticalMaterialProperties('nacre', { iridescenceThicknessMinimum: 600 }),
  ).toThrow('minimum exceeds maximum')
})
