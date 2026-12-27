import { describe, expect, test } from 'bun:test'
import type { SceneMaterial } from '@pascal-app/core'
import { type ActivePaintMaterial, describeActivePaintMaterial } from './material-paint'

const brush = (fields: Partial<ActivePaintMaterial>) =>
  ({ sourceTarget: 'wall', ...fields }) as ActivePaintMaterial

describe('the active-material card', () => {
  test('shows a material the eyedropper took inline, not "No material chosen"', () => {
    const card = describeActivePaintMaterial(
      brush({ material: { properties: { color: '#336699' } } as ActivePaintMaterial['material'] }),
      undefined,
    )
    expect(card.name).toBe('Custom')
    expect(card.swatch).toEqual({ color: '#336699', imageUrl: null, tinted: false })
  })

  test("an inline material's browser-readable texture is its swatch image", () => {
    const card = describeActivePaintMaterial(
      brush({
        material: {
          properties: { color: '#ffffff' },
          texture: { url: 'https://example.com/oak.webp' },
        } as ActivePaintMaterial['material'],
      }),
      undefined,
    )
    expect(card.swatch).toEqual({
      color: '#ffffff',
      imageUrl: 'https://example.com/oak.webp',
      tinted: false,
    })
  })

  test('a scene material shows its own texture too', () => {
    const sceneMaterial = {
      id: 'scene_oak',
      name: 'Oak floor',
      material: { properties: { color: '#aa8855' }, texture: { url: '/oak.jpg' } },
    } as SceneMaterial
    const card = describeActivePaintMaterial(
      brush({ materialPreset: 'scene:scene_oak' }),
      sceneMaterial,
    )
    expect(card).toEqual({
      swatch: { color: '#aa8855', imageUrl: '/oak.jpg', tinted: true },
      name: 'Oak floor',
      source: 'Scene material',
    })
  })

  test('an empty brush asks for a pick', () => {
    expect(describeActivePaintMaterial(null, undefined)).toEqual({
      swatch: null,
      name: 'No material chosen',
      source: 'Pick one below',
    })
  })
})
