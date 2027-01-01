import { describe, expect, test } from 'bun:test'
import { type AnyNode, SiteNode, TerrainTileNode } from '../schema'
import { encodeTerrainField } from './terrain-codec'
import { createTerrainField, heightAt, type TerrainField } from './terrain-field'
import { raycastTerrain } from './terrain-raycast'
import { persistedTerrainFieldOf } from './terrain-source-persisted'

/** The same samples as a dense grid, and as the one tile of a Terrain v2 site. */
function grounds(shape: (col: number, row: number) => number) {
  const dense = createTerrainField({ cols: 65, rows: 65 })
  for (let row = 0; row < 65; row++)
    for (let col = 0; col < 65; col++) dense.heights[row * 65 + col] = shape(col, row)
  const site = SiteNode.parse({ id: 'site_ray', terrainVersion: 2 })
  const tile = TerrainTileNode.parse({
    id: 'terrain-tile_ray',
    parentId: site.id,
    ix: 0,
    iz: 0,
    heights: encodeTerrainField(dense).heights,
  })
  const nodes: Record<string, AnyNode> = { [site.id]: site, [tile.id]: tile }
  const tiled = persistedTerrainFieldOf(site, nodes) as TerrainField
  expect(tiled.readHeightAt).toBeDefined()
  return { dense, tiled }
}

describe('first contact on tiled ground', () => {
  test('finds the rising face of a crest the ray is through within half a cell', () => {
    // One sample 1 m up. At z = 15.975 the section is above the ray only between two half-cell stops.
    const { dense, tiled } = grounds((col, row) => (col === 32 && row === 32 ? 100 : 0))
    for (let cm = 31; cm <= 94; cm++) {
      const ray = [
        [15.625, cm / 100, 15.975],
        [1, 0, 0],
      ] as const
      const hit = raycastTerrain(tiled, ...ray)
      expect(hit?.t).toBeCloseTo((cm / 100 - 0.2) / 2, 6)
      expect(hit?.t).toBeCloseTo(raycastTerrain(dense, ...ray)!.t, 6)
    }
  })

  test('is the contact of the same samples in a dense grid, from every side', () => {
    let seed = 7
    const random = () => {
      seed = (seed * 48271) % 2147483647
      return seed / 2147483647
    }
    const { dense, tiled } = grounds(() => Math.round(random() * 120))
    let hits = 0
    for (let i = 0; i < 2000; i++) {
      // Well within the tile, and steep enough to meet the ground before its edge.
      const angle = random() * Math.PI * 2
      const origin = [10 + random() * 12, 1.3 + random() * 2, 10 + random() * 12] as const
      const direction = [Math.cos(angle) * 2, -0.9 - random(), Math.sin(angle) * 2] as const
      const expected = raycastTerrain(dense, origin, direction)
      const hit = raycastTerrain(tiled, origin, direction)
      expect(hit?.t).toBeCloseTo(expected!.t, 5)
      expect(hit!.y).toBeCloseTo(heightAt(tiled, hit!.x, hit!.z), 9)
      hits++
    }
    expect(hits).toBe(2000)
  })

  test('goes on past the tiles, and ends where there is no ground to meet', () => {
    const { tiled } = grounds(() => 0)
    expect(raycastTerrain(tiled, [-3, 2, 16], [0, -1, 0])?.y).toBe(0)
    expect(raycastTerrain(tiled, [16, 2, 16], [0, 1, 0])).toBeNull()
    expect(raycastTerrain(tiled, [16, 2, 16], [1, 0, 0.3])).toBeNull()
    expect(raycastTerrain(tiled, [16, 2, 16], [0, 0, 0])).toBeNull()
    expect(raycastTerrain(tiled, [16, 2, 16], [Number.NaN, -1, 0])).toBeNull()
  })
})
