import { describe, expect, test } from 'bun:test'
import { type AnyNode, SiteNode, TerrainBreakNode, TerrainTileNode } from '../schema'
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

  test('touches a crest it only grazes, from either side, where the dense grid does', () => {
    // At z = 15.975 the spike's section is a plateau at the ray's own height, 0.95 m.
    const { dense, tiled } = grounds((col, row) => (col === 32 && row === 32 ? 100 : 0))
    for (const [x, dx, t] of [
      [15, 1, 1],
      [17, -1, 0.975],
    ] as const) {
      const ray = [
        [x, 0.95, 15.975],
        [dx, 0, 0],
      ] as const
      expect(raycastTerrain(dense, ...ray)?.t).toBeCloseTo(t, 9)
      expect(raycastTerrain(tiled, ...ray)?.t).toBeCloseTo(t, 9)
    }
  })

  test('touches the tip of a spike from every bearing and at every speed', () => {
    const { dense, tiled } = grounds((col, row) => (col === 32 && row === 32 ? 100 : 0))
    for (let degrees = 0; degrees < 360; degrees += 15) {
      for (const speed of [1e-7, 1, 1e7]) {
        const angle = (degrees * Math.PI) / 180
        const direction = [Math.cos(angle) * speed, 0, Math.sin(angle) * speed] as const
        // Three metres short of the tip, which is at (16, 1, 16).
        const origin = [16 - Math.cos(angle) * 3, 1, 16 - Math.sin(angle) * 3] as const
        const expected = raycastTerrain(dense, origin, direction)
        const hit = raycastTerrain(tiled, origin, direction)
        expect(hit === null).toBe(expected === null)
        if (expected) expect(hit!.t * speed).toBeCloseTo(expected.t * speed, 6)
      }
    }
  })

  test('touches a crest of no height that runs along the diagonal of a cell, from either side', () => {
    // A centimetre under the datum everywhere, but for the two ends of one diagonal.
    const { dense, tiled } = grounds((col, row) =>
      (col === 31 && row === 32) || (col === 32 && row === 31) ? 0 : -1,
    )
    // The diagonal runs from (15.5, 16) to (16, 15.5).
    for (const z of [15.625, 15.63, 15.7, 15.875, 15.99])
      for (const [x, dx] of [
        [15, 1],
        [17, -1],
        [15, 1e7],
        [17, -1e7],
        [15, 1e-7],
      ] as const) {
        const ray = [
          [x, 0, z],
          [dx, 0, 0],
        ] as const
        const expected = raycastTerrain(dense, ...ray)!
        const hit = raycastTerrain(tiled, ...ray)!
        expect(expected.x).toBeCloseTo(31.5 - z, 9)
        expect(hit.x).toBeCloseTo(expected.x, 9)
        expect(hit.t / expected.t).toBeCloseTo(1, 9)
        expect(hit.y).toBeCloseTo(0, 12)
      }
  })

  test('reaches the far end of a long site', () => {
    const site = SiteNode.parse({ id: 'site_strip', terrainVersion: 2 })
    const nodes: Record<string, AnyNode> = { [site.id]: site }
    for (let ix = 0; ix < 70; ix++) {
      const field = createTerrainField({ cols: 65, rows: 65 })
      // A wall across the last tile, 1 m high at x = 2224.
      if (ix === 69) for (let row = 0; row < 65; row++) field.heights[row * 65 + 32] = 100
      const tile = TerrainTileNode.parse({
        id: `terrain-tile_strip${ix}`,
        parentId: site.id,
        ix,
        iz: 0,
        heights: encodeTerrainField(field).heights,
      })
      nodes[tile.id] = tile
    }
    const strip = persistedTerrainFieldOf(site, nodes) as TerrainField
    for (const speed of [1, 250]) {
      const hit = raycastTerrain(strip, [1, 0.5, 16], [speed, 0, 0])
      expect(hit?.x).toBeCloseTo(2223.75, 5)
      expect(hit!.t * speed).toBeCloseTo(2222.75, 5)
    }
  })

  test('the ground in front of a break wins over its face, whatever the length of the direction', () => {
    const site = SiteNode.parse({ id: 'site_break', terrainVersion: 2 })
    const edge = TerrainBreakNode.parse({
      id: 'terrain-break_ray',
      parentId: site.id,
      kind: 'cliff',
      line: [
        [4, 0],
        [4, 8],
      ],
      left: 5,
      right: 2,
    })
    const ground = persistedTerrainFieldOf(site, { [site.id]: site, [edge.id]: edge })!
    // Down at 45° onto the 5 m side, one metre before the face at x = 4.
    for (const speed of [1, 1e7, 1e-7, 1e-13]) {
      const hit = raycastTerrain(ground, [1, 7, 3], [speed, -speed, 0])
      expect([hit?.x, hit?.y, hit?.z].map((value) => Math.round(value! * 1e5) / 1e5)).toEqual([
        3, 5, 3,
      ])
      expect(hit!.t * speed).toBeCloseTo(2, 5)
      // Level with the middle of the face, from the low side.
      const face = raycastTerrain(ground, [6, 3.5, 3], [-speed, 0, 0])
      expect(face?.x).toBeCloseTo(4, 6)
      expect(face!.t * speed).toBeCloseTo(2, 6)
    }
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
