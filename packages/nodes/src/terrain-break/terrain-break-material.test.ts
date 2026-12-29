import { describe, expect, test } from 'bun:test'
import {
  createTerrainField,
  encodeTerrainField,
  persistedTerrainFieldOf,
  SiteNode,
  TerrainBreakNode,
} from '@pascal-app/core'
import { DoubleSide, type Mesh } from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { resolveRockColorHex } from '../site/terrain-slope-material'
import { buildTerrainBreakGeometry } from './geometry'
import { terrainBreakMaterial } from './material'

describe('terrain-break rock color resolution and face slot material', () => {
  test('resolveRockColorHex uses catalog previewColor instead of neutral #ffffff texture multiplier', () => {
    expect(resolveRockColorHex('library:flooring-greenlabradorite')).toBe('#313828')
    expect(resolveRockColorHex('#262930')).toBe('#262930')
    expect(
      resolveRockColorHex('scene:mat_custom', {
        mat_custom: {
          id: 'mat_custom',
          name: 'Custom cliff',
          material: {
            properties: {
              color: '#33363b',
              roughness: 0.9,
              metalness: 0,
              opacity: 1,
              transparent: false,
              side: 'front',
            },
          },
        },
      }),
    ).toBe('#33363b')
    expect(
      resolveRockColorHex('scene:mat_tex', {
        mat_tex: {
          id: 'mat_tex',
          name: 'Textured cliff',
          material: {
            properties: {
              color: '#ffffff',
              roughness: 0.9,
              metalness: 0,
              opacity: 1,
              transparent: false,
              side: 'front',
            },
            texture: { url: 'https://example.com/albedo.png' },
          },
        },
      }),
    ).toBeUndefined()
  })

  test('terrainBreakMaterial clones explicit faceMaterial with DoubleSide and buildTerrainBreakGeometry uses site.slots.rock', () => {
    const faceMat = new MeshStandardNodeMaterial({ color: '#2b2f36', roughness: 0.9 })
    const cloned = terrainBreakMaterial('cliff', { faceMaterial: faceMat })
    expect(cloned).not.toBe(faceMat)
    expect(cloned.side).toBe(DoubleSide)

    const ground = createTerrainField({ origin: [0, 0], cols: 9, rows: 9, spacing: 0.5 })
    const edge = TerrainBreakNode.parse({
      id: 'terrain-break_testmat',
      parentId: 'site_testmat',
      kind: 'cliff',
      left: 3,
      right: 'ground',
      line: [
        [1, 1],
        [3, 1],
      ],
    })
    const site = SiteNode.parse({
      id: 'site_testmat',
      slots: { rock: 'library:flooring-greenlabradorite' },
      children: [edge.id],
      terrain: encodeTerrainField(ground),
    })
    const field = persistedTerrainFieldOf(site, { [site.id]: site, [edge.id]: edge })!
    const group = buildTerrainBreakGeometry(edge, {
      parent: site,
      children: [],
      siblings: [],
      resolve: ((id: string) =>
        id === site.id ? site : id === edge.id ? edge : { type: 'terrain-tile', id }) as never,
      materials: {},
    })
    expect(field).toBeDefined()
    expect(group.children.length).toBeGreaterThan(0)
    const mesh = group.children[0] as Mesh
    expect((mesh.material as MeshStandardNodeMaterial).colorNode).toBeDefined()
  })
})
