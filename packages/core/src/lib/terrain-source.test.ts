import { describe, expect, test } from 'bun:test'
import { queryNodes, registerNodeQueries } from '../runtime/node-queries'
import { type AnyNode, SiteNode, TerrainBreakNode, TerrainTileNode } from '../schema'
import { encodeTerrainField } from './terrain-codec'
import {
  applyHeightPatch,
  createTerrainField,
  flattenPatch,
  heightAt,
  heightAtSample,
} from './terrain-field'
import { commitTerrainField, terrainFieldForEdit, terrainFieldOf } from './terrain-source'
import { persistedTerrainFieldOf } from './terrain-source-persisted'
import { tileFieldOf } from './terrain-tiles'

/** A record that answers queries as the store's own does. */
function registerImmutable(nodes: Record<string, AnyNode>) {
  const scanned = { ...nodes }
  registerNodeQueries(nodes, (where) => queryNodes(scanned, where), undefined, { immutable: true })
}

function sculptedField() {
  const base = createTerrainField({ cols: 9, rows: 9, spacing: 1 })
  const patch = flattenPatch(base, { minX: 2, minZ: 2, maxX: 5, maxZ: 5 }, 2.5)
  return applyHeightPatch(base, patch as never)
}

describe('terrainFieldOf', () => {
  test('null for a site with no terrain — the flat-ground fast path', () => {
    expect(terrainFieldOf(null)).toBeNull()
    expect(terrainFieldOf(undefined)).toBeNull()
    expect(terrainFieldOf({ terrain: undefined })).toBeNull()
  })

  test('decodes a site with terrain', () => {
    const field = sculptedField()
    const site = { terrain: encodeTerrainField(field) }
    const resolved = terrainFieldOf(site)
    expect(resolved).not.toBeNull()
    expect(heightAt(resolved as never, 3, 3)).toBeCloseTo(2.5, 6)
  })

  test('returns the identical field object on repeat reads — decode runs once', () => {
    const site = { terrain: encodeTerrainField(sculptedField()) }
    const a = terrainFieldOf(site)
    const b = terrainFieldOf(site)
    expect(a).toBe(b)
  })

  test('a new terrain object misses the cache — object identity is the version key', () => {
    const first = sculptedField()
    const second = applyHeightPatch(
      first,
      flattenPatch(
        first,
        {
          minX: 2,
          minZ: 2,
          maxX: 5,
          maxZ: 5,
        },
        7,
      ) as never,
    )

    const before = terrainFieldOf({ terrain: encodeTerrainField(first) })
    const after = terrainFieldOf({ terrain: encodeTerrainField(second) })
    expect(heightAt(before as never, 3, 3)).toBeCloseTo(2.5, 6)
    expect(heightAt(after as never, 3, 3)).toBeCloseTo(7, 6)
  })

  test('null for corrupt terrain, and the failed decode is not retried', () => {
    const site = { terrain: { type: 'heightfield', cols: 2, rows: 2, heights: '!!!' } as never }
    expect(terrainFieldOf(site)).toBeNull()
    // Second call takes the WeakSet path; asserting it still returns null is the
    // observable half — that it skipped the decode is the point of the WeakSet.
    expect(terrainFieldOf(site)).toBeNull()
  })
})

describe('terrainFieldForEdit', () => {
  test('returns the existing field when the site has terrain', () => {
    const site = { terrain: encodeTerrainField(sculptedField()) }
    const field = terrainFieldForEdit(site)
    expect(heightAt(field, 3, 3)).toBeCloseTo(2.5, 6)
  })

  test('returns a fresh flat field when the site has none', () => {
    const field = terrainFieldForEdit(null, { cols: 17, rows: 17, spacing: 0.25 })
    expect(field.cols).toBe(17)
    expect(field.spacing).toBe(0.25)
    expect(heightAt(field, 1, 1)).toBe(0)
  })

  test('does not fabricate terrain on the site — the caller decides to persist', () => {
    const site: { terrain?: never } = {}
    terrainFieldForEdit(site)
    expect(site.terrain).toBeUndefined()
  })
})

describe('commitTerrainField', () => {
  test('committed data retains sample storage and repeated reads share the cached authority', () => {
    const field = sculptedField()
    const data = commitTerrainField(field)
    const resolved = terrainFieldOf({ terrain: data })
    expect(resolved?.heights).toBe(field.heights)
    expect(terrainFieldOf({ terrain: data })).toBe(resolved)
    expect(heightAt(resolved as never, 3, 3)).toBe(2.5)
  })

  test('the encoded data is still independently decodable', () => {
    const field = sculptedField()
    const data = commitTerrainField(field)
    // Priming must not be load-bearing: a fresh process (no cache) must get the
    // same heights back from the bytes alone.
    const roundTripped = JSON.parse(JSON.stringify(data))
    const decoded = terrainFieldOf({ terrain: roundTripped })
    expect(decoded).not.toBe(field)
    expect(Array.from(decoded?.heights ?? [])).toEqual(Array.from(field.heights))
  })
})

describe('persistedTerrainFieldOf authority caching', () => {
  function tiledSiteGraph() {
    const base = createTerrainField({ cols: 65, rows: 65, spacing: 0.5 })
    const tileField = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    tileField.heights.fill(200)
    const tile = TerrainTileNode.parse({
      id: 'terrain-tile_0_0',
      parentId: 'site_cache',
      ix: 0,
      iz: 0,
      level: 0,
      step: 0.01,
      heights: encodeTerrainField(tileField).heights,
    })
    const brk = TerrainBreakNode.parse({
      id: 'terrain-break_0',
      parentId: 'site_cache',
      kind: 'retaining',
      line: [
        [10, -10],
        [10, 42],
      ],
      left: 'ground',
      right: 0,
    })
    const site = SiteNode.parse({
      id: 'site_cache',
      terrainVersion: 2,
      terrain: encodeTerrainField(base),
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [32, 0],
          [32, 32],
          [0, 32],
        ],
      },
      children: [tile.id, brk.id],
    })
    const nodes: Record<string, AnyNode> = {
      [site.id]: site,
      [tile.id]: tile,
      [brk.id]: brk,
    }
    return { site, tile, brk, nodes }
  }

  test('nodes-free persistedTerrainFieldOf calls do not evict multi-tile authority on unrelated site edits', () => {
    const { site, nodes } = tiledSiteGraph()
    const initial = persistedTerrainFieldOf(site, nodes)
    expect(initial).not.toBeNull()

    // Simulates siteBrief() -> groundOf() calling persistedTerrainFieldOf(site) without nodes.
    persistedTerrainFieldOf(site)

    const updatedSite: SiteNode = {
      ...site,
      children: [...site.children, 'item_tree_1'],
      slots: { ground: 'material_grass' },
    }
    const nextNodes: Record<string, AnyNode> = {
      ...nodes,
      [updatedSite.id]: updatedSite,
    }
    const next = persistedTerrainFieldOf(updatedSite, nextNodes)
    expect(next).toBe(initial)
  })

  test('break slots, kind, or batterDeg edits keep authority identity while geometric break edits rebuild it', () => {
    const { site, brk, nodes } = tiledSiteGraph()
    const initial = persistedTerrainFieldOf(site, nodes)
    expect(initial).not.toBeNull()

    const cosmeticBreak = TerrainBreakNode.parse({
      ...brk,
      kind: 'cliff',
      batterDeg: 15,
      slots: { face: 'material_stone' },
    })
    const cosmeticNodes: Record<string, AnyNode> = {
      ...nodes,
      [cosmeticBreak.id]: cosmeticBreak,
    }
    expect(persistedTerrainFieldOf(site, cosmeticNodes)).toBe(initial)

    const raisedBreak = TerrainBreakNode.parse({
      ...cosmeticBreak,
      right: 5,
    })
    const raisedNodes: Record<string, AnyNode> = {
      ...cosmeticNodes,
      [raisedBreak.id]: raisedBreak,
    }
    const updated = persistedTerrainFieldOf(site, raisedNodes)
    expect(updated).not.toBe(initial)
    expect(heightAt(updated as never, 20, 16)).toBeCloseTo(5, 6)
  })

  test('distant out-of-range tiles do not collide in packed grid lookup and large coordinates terminate', () => {
    const localField = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    localField.heights.fill(100)
    const distantField = createTerrainField({
      origin: [32, -2_097_152 * 32],
      cols: 65,
      rows: 65,
      spacing: 0.5,
    })
    distantField.heights.fill(700)
    const localTile = TerrainTileNode.parse({
      id: 'terrain-tile_local',
      parentId: 'site_far',
      ix: 0,
      iz: 0,
      level: 0,
      step: 0.01,
      heights: encodeTerrainField(localField).heights,
    })
    const distantTile = TerrainTileNode.parse({
      id: 'terrain-tile_far',
      parentId: 'site_far',
      ix: 1,
      iz: -2_097_152,
      level: 0,
      step: 0.01,
      heights: encodeTerrainField(distantField).heights,
    })
    const site = SiteNode.parse({
      id: 'site_far',
      children: [localTile.id, distantTile.id],
    })
    const field = persistedTerrainFieldOf(site, {
      [site.id]: site,
      [localTile.id]: localTile,
      [distantTile.id]: distantTile,
    })
    expect(field).not.toBeNull()
    expect(heightAt(field as never, 16, 16)).toBeCloseTo(1, 6)
    expect(heightAt(field as never, 48, -2_097_152 * 32 + 16)).toBeCloseTo(7, 6)
    // Huge finite coordinates must not hang in precision-saturated index loops.
    expect(heightAt(field as never, 2 ** 60, 0)).toBe(0)
  })

  test('cross-immutability calls reuse immutable store authority without evicting snapshots and still catch mutable edits', () => {
    const { site, tile, brk, nodes } = tiledSiteGraph()
    const immutableNodes: Record<string, AnyNode> = { ...nodes }
    registerImmutable(immutableNodes)
    const initial = persistedTerrainFieldOf(site, immutableNodes)
    expect(initial).not.toBeNull()

    // Simulate SiteRenderer building a fresh plain subset record after an unrelated site child edit.
    const updatedSite: SiteNode = {
      ...site,
      children: [...site.children, 'item_bench_1'],
    }
    const plainSubset: Record<string, AnyNode> = {
      [updatedSite.id]: updatedSite,
      [tile.id]: tile,
      [brk.id]: brk,
    }
    expect(persistedTerrainFieldOf(updatedSite, plainSubset)).toBe(initial)

    // Subsequent in-place mutation on a mutable break invalidates immediately.
    ;(brk as { right: number | 'ground' }).right = 9
    const afterMutation = persistedTerrainFieldOf(updatedSite, plainSubset)
    expect(afterMutation).not.toBe(initial)
    expect(heightAt(afterMutation as never, 20, 16)).toBeCloseTo(9, 6)
  })

  test('plain (non-immutable) cache entries are reused by freshly cloned immutable records and subsequent plain edits', () => {
    const { site, tile, brk, nodes } = tiledSiteGraph()
    // 1) Plain/non-immutable caller populates authorityByInputs first.
    const initial = persistedTerrainFieldOf(site, nodes)
    expect(initial).not.toBeNull()

    // 2) Immutable store record with freshly cloned site, tile, and break objects must reuse `initial`.
    const clonedSite: SiteNode = {
      ...site,
      polygon: site.polygon
        ? {
            ...site.polygon,
            points: site.polygon.points.map(([x, z]) => [x, z] as [number, number]),
          }
        : undefined,
    }
    const clonedTile: TerrainTileNode = { ...tile }
    const clonedBreak: TerrainBreakNode = {
      ...brk,
      line: brk.line.map(([x, z]) => [x, z] as [number, number]),
    }
    const immutableClones: Record<string, AnyNode> = {
      [clonedSite.id]: clonedSite,
      [clonedTile.id]: clonedTile,
      [clonedBreak.id]: clonedBreak,
    }
    registerImmutable(immutableClones)
    expect(persistedTerrainFieldOf(clonedSite, immutableClones)).toBe(initial)

    // 3) Another immutable child edit still hits the O(1) reference fast path and keeps `initial`.
    const childAddedImmutable: SiteNode = {
      ...clonedSite,
      children: [...clonedSite.children, 'item_bench_2'],
    }
    const nextImmutable: Record<string, AnyNode> = {
      ...immutableClones,
      [childAddedImmutable.id]: childAddedImmutable,
    }
    registerImmutable(nextImmutable)
    expect(persistedTerrainFieldOf(childAddedImmutable, nextImmutable)).toBe(initial)

    // 4) Subsequent plain/non-immutable edit to site.children also reuses `initial`.
    const plainAfter: Record<string, AnyNode> = {
      [childAddedImmutable.id]: { ...childAddedImmutable, slots: { ground: 'material_paint' } },
      [clonedTile.id]: { ...clonedTile },
      [clonedBreak.id]: { ...clonedBreak },
    }
    expect(persistedTerrainFieldOf(plainAfter[clonedSite.id] as SiteNode, plainAfter)).toBe(initial)
  })

  test('in-place mutation of site.terrain.heights invalidates fieldCache even after another site intervenes', () => {
    const graphA = tiledSiteGraph()
    const initialA = persistedTerrainFieldOf(graphA.site, graphA.nodes)
    expect(initialA).not.toBeNull()

    // Intervening call on another site overwrites/rotates unrelated entries.
    const otherTerrain = encodeTerrainField(sculptedField())
    const otherSite = SiteNode.parse({ id: 'site_other', terrain: otherTerrain })
    expect(persistedTerrainFieldOf(otherSite, { [otherSite.id]: otherSite })).not.toBeNull()

    // Mutate graphA.site.terrain.heights in place while keeping the same TerrainData object reference.
    const raisedBase = createTerrainField({ cols: 65, rows: 65, spacing: 0.5 })
    raisedBase.heights.fill(450)
    const encodedRaised = encodeTerrainField(raisedBase)
    const mutableTerrain = graphA.site.terrain as { heights: string }
    mutableTerrain.heights = encodedRaised.heights

    // Also remove tile so base height directly governs surface reads.
    const plainNoTile: Record<string, AnyNode> = {
      [graphA.site.id]: graphA.site,
    }
    const updatedA = persistedTerrainFieldOf(graphA.site, plainNoTile)
    expect(updatedA).not.toBeNull()
    expect(heightAt(updatedA as never, 16, 16)).toBeCloseTo(4.5, 6)
  })

  test('in-place break.line mutation invalidates flagTables and break slots clone + tile edit preserves break sides', () => {
    const { site, tile, brk, nodes } = tiledSiteGraph()
    const initial = persistedTerrainFieldOf(site, nodes)
    expect(initial).not.toBeNull()
    // Warm left ('ground' -> 2m) and right (0m) reads for break line at x=10.
    expect(heightAt(initial as never, 6, 16)).toBeCloseTo(2, 6)
    expect(heightAt(initial as never, 16, 16)).toBeCloseTo(0, 6)

    // Mutate break polyline coordinates in place from x=10 to x=22.
    brk.line[0]![0] = 22
    brk.line[1]![0] = 22
    const moved = persistedTerrainFieldOf(site, nodes)
    expect(moved).not.toBeNull()
    expect(moved).not.toBe(initial)
    expect(heightAt(moved as never, 16, 16)).toBeCloseTo(2, 6)
    expect(heightAt(moved as never, 25, 16)).toBeCloseTo(0, 6)

    // Replace break with a cloned node changing only slots, while updating the tile to 3m.
    const clonedBreak = TerrainBreakNode.parse({
      ...brk,
      slots: { face: 'material_granite' },
    })
    const raisedTileField = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    raisedTileField.heights.fill(300)
    const updatedTile = TerrainTileNode.parse({
      ...tile,
      heights: encodeTerrainField(raisedTileField).heights,
    })
    const afterTileAndSlots: Record<string, AnyNode> = {
      [site.id]: site,
      [updatedTile.id]: updatedTile,
      [clonedBreak.id]: clonedBreak,
    }
    const rebuilt = persistedTerrainFieldOf(site, afterTileAndSlots)
    expect(rebuilt).not.toBeNull()
    expect(heightAt(rebuilt as never, 16, 16)).toBeCloseTo(3, 6)
    expect(heightAt(rebuilt as never, 25, 16)).toBeCloseTo(0, 6)
  })

  test('mutable graph edits after cross-immutability reuse never leak into the immutable cached field', () => {
    const { site, tile, brk, nodes } = tiledSiteGraph()
    const plainRight7 = TerrainBreakNode.parse({ ...brk, right: 7 })
    const plainNodes: Record<string, AnyNode> = {
      ...nodes,
      [plainRight7.id]: plainRight7,
    }
    const plainField = persistedTerrainFieldOf(site, plainNodes)
    expect(plainField).not.toBeNull()
    expect(heightAt(plainField as never, 20, 16)).toBeCloseTo(7, 6)

    const clonedSite: SiteNode = {
      ...site,
      polygon: site.polygon
        ? {
            ...site.polygon,
            points: site.polygon.points.map(([x, z]) => [x, z] as [number, number]),
          }
        : undefined,
    }
    const clonedTile: TerrainTileNode = { ...tile }
    const clonedBreak: TerrainBreakNode = {
      ...plainRight7,
      line: plainRight7.line.map(([x, z]) => [x, z] as [number, number]),
    }
    const immutableNodes: Record<string, AnyNode> = {
      [clonedSite.id]: clonedSite,
      [clonedTile.id]: clonedTile,
      [clonedBreak.id]: clonedBreak,
    }
    registerImmutable(immutableNodes)
    const immutableField = persistedTerrainFieldOf(clonedSite, immutableNodes)
    expect(immutableField).toBe(plainField)

    ;(plainRight7 as { right: number | 'ground' }).right = 30
    plainRight7.line[0]![0] = 99
    expect(heightAt(immutableField as never, 20, 16)).toBeCloseTo(7, 6)
    expect(
      heightAt(persistedTerrainFieldOf(clonedSite, immutableNodes) as never, 20, 16),
    ).toBeCloseTo(7, 6)
  })

  test('in-place tile heights, straight-to-bent break line, and nodes-free base heights invalidate stale caches', () => {
    // 1. In-place tile heights mutation invalidates tileFieldOf.
    const { site, tile, nodes } = tiledSiteGraph()
    const flatField = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    const raisedField = createTerrainField({ origin: [0, 0], cols: 65, rows: 65, spacing: 0.5 })
    raisedField.heights.fill(700)
    const mutableTile = TerrainTileNode.parse({
      ...tile,
      heights: encodeTerrainField(flatField).heights,
    })
    expect(heightAtSample(tileFieldOf(mutableTile)!, 0, 0)).toBeCloseTo(0, 6)
    ;(mutableTile as { heights: string }).heights = encodeTerrainField(raisedField).heights
    expect(heightAtSample(tileFieldOf(mutableTile)!, 0, 0)).toBeCloseTo(7, 6)
    const updatedTileField = persistedTerrainFieldOf(site, {
      [site.id]: site,
      [mutableTile.id]: mutableTile,
    })
    expect(heightAt(updatedTileField as never, 16, 16)).toBeCloseTo(7, 6)

    // 2. Bending a previously straight 3-point open break in place invalidates break line caches.
    const straightBreak = TerrainBreakNode.parse({
      id: 'terrain-break_bend',
      parentId: site.id,
      kind: 'retaining',
      line: [
        [10, 0],
        [10, 16],
        [10, 32],
      ],
      left: 1,
      right: 7,
    })
    const bendNodes: Record<string, AnyNode> = {
      [site.id]: site,
      [tile.id]: tile,
      [straightBreak.id]: straightBreak,
    }
    const beforeBend = persistedTerrainFieldOf(site, bendNodes)
    expect(heightAt(beforeBend as never, 15, 16)).toBeCloseTo(7, 6)

    straightBreak.line[1]![0] = 20
    const afterBend = persistedTerrainFieldOf(site, bendNodes)
    const bentCopy = TerrainBreakNode.parse({
      ...straightBreak,
      line: [
        [10, 0],
        [20, 16],
        [10, 32],
      ],
    })
    const freshAfterBend = persistedTerrainFieldOf(site, {
      [site.id]: site,
      [tile.id]: tile,
      [bentCopy.id]: bentCopy,
    })
    expect(heightAt(afterBend as never, 15, 16)).toBeCloseTo(1, 6)
    expect(heightAt(afterBend as never, 15, 16)).toBeCloseTo(
      heightAt(freshAfterBend as never, 15, 16),
      6,
    )

    // 3. Nodes-free persistedTerrainFieldOf sees in-place site.terrain.heights edits.
    const nfBase0 = createTerrainField({ origin: [0, 0], cols: 9, rows: 9, spacing: 1 })
    const nfBase7 = createTerrainField({ origin: [0, 0], cols: 9, rows: 9, spacing: 1 })
    nfBase7.heights.fill(700)
    const nfSite = SiteNode.parse({
      id: 'site_nodes_free_mut',
      terrain: encodeTerrainField(nfBase0),
    })
    expect(heightAt(persistedTerrainFieldOf(nfSite) as never, 4, 4)).toBeCloseTo(0, 6)
    ;(nfSite.terrain as { heights: string }).heights = encodeTerrainField(nfBase7).heights
    expect(heightAt(persistedTerrainFieldOf(nfSite) as never, 4, 4)).toBeCloseTo(7, 6)
  })
})
