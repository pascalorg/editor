import { expect, test } from 'bun:test'
import { ItemNode } from '@pascal-app/core'
import { bootstrapLevel, type VisualLevel } from '@pascal-app/viewer/geometry'
import { Matrix4 } from 'three'
import {
  itemLoadSphere,
  itemStandIns,
  itemTierMesh,
  itemTiers,
  itemVisualBounds,
  itemVisualUrls,
} from './visual-tiers'

const firstLevel = (node: ItemNode, level: VisualLevel, pixels: number) =>
  bootstrapLevel(level, pixels, itemStandIns(node))

const baseUrl = 'https://example.com/fixture.glb'
const catalog = {
  version: 1,
  bounds: { min: [-1, 0, -1], max: [1, 2, 1] },
  base: { url: baseUrl, hash: 'a'.repeat(64), triangles: 15000 },
  mid: { hash: 'b'.repeat(64), triangles: 4000 },
  far: { url: '/far.glb', triangles: 100 },
}
const catalogNode = (visualLods?: object) =>
  ItemNode.parse({
    id: 'item_catalog',
    scale: [2, 1, 1],
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'furniture',
      thumbnail: '',
      src: baseUrl,
      offset: [1, 2, 3],
      scale: [-2, 1, 3],
      visualLods,
    },
  })

test('catalog URLs and hashes share corrected bounds and fall back to the nearest finer tier', () => {
  const node = catalogNode(catalog)
  expect(node.source).toBeUndefined()
  expect(itemVisualUrls(node)).toEqual([baseUrl, `artifact://${catalog.mid.hash}`, catalog.far.url])
  const bounds = itemVisualBounds(node)
  expect(bounds.min.toArray()).toEqual([-2, 2, 0])
  expect(bounds.max.toArray()).toEqual([6, 4, 6])
  expect(itemVisualUrls(catalogNode({ ...catalog, mid: undefined }))).toEqual([
    baseUrl,
    baseUrl,
    catalog.far.url,
  ])
  const mid = `artifact://${catalog.mid.hash}`
  expect(itemVisualUrls(catalogNode({ ...catalog, far: undefined }))).toEqual([baseUrl, mid, mid])
  expect(
    itemVisualUrls(catalogNode({ ...catalog, far: { ...catalog.far, triangles: 4010 } })),
  ).toEqual([baseUrl, mid, mid])
  expect(itemVisualUrls(catalogNode())).toBeUndefined()
  expect(
    itemVisualUrls(catalogNode({ ...catalog, mid: catalog.base, far: undefined })),
  ).toBeUndefined()
  node.asset.src = '/new.glb'
  expect(itemVisualUrls(node)).toBeUndefined()
  node.asset.src = baseUrl
  node.asset.interactive = { controls: [], effects: [] }
  expect(itemVisualUrls(node)).toBeUndefined()
  for (const mid of [
    { triangles: 1 },
    { triangles: 1, url: 'javascript:bad' },
    { triangles: 1, hash: 'bad' },
  ])
    expect(() => catalogNode({ ...catalog, mid })).toThrow()
})

test('script tiers take precedence, honor reuse and cull and never bypass interaction gates', () => {
  const node = ItemNode.parse({
    ...catalogNode(catalog),
    source: {
      kind: 'script',
      script: 'c'.repeat(64),
      artifact: catalog.base.hash,
      manifest: {
        triangles: 15000,
        bounds: catalog.bounds,
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: {
            storedTriangles: 15000,
            drawnTriangles: 15000,
            storedBytes: 8000,
            geometryBytes: 6000,
            drawGroups: 1,
          },
          lod1: { kind: 'reuse', level: 0 },
          lod2: { kind: 'cull' },
        },
      },
    },
  })
  const base = `artifact://${catalog.base.hash}`
  expect(itemVisualUrls(node)).toEqual([base, base, null])
  const manifest = node.source!.manifest
  manifest.lods!.lod2 = { kind: 'reuse', level: 1 }
  expect(itemVisualUrls(node)).toEqual([base, base, base])
  manifest.collider = true
  expect(itemVisualUrls(node)).toBeUndefined()
  manifest.collider = false
  manifest.animations = [{ name: 'open', duration: 1 }]
  expect(itemVisualUrls(node)).toBeUndefined()
  manifest.animations = []
  manifest.lods = undefined
  expect(itemVisualUrls(node)).toBeUndefined()
})

test('an empty place first gets its middle mesh, and its far one only when tiny on screen', () => {
  const cost = {
    drawnTriangles: 9000,
    storedTriangles: 9000,
    storedBytes: 900_000,
    geometryBytes: 1,
    drawGroups: 4,
  }
  const mesh = (artifact: string, drawnTriangles: number) => ({
    kind: 'mesh' as const,
    artifact: artifact.repeat(64),
    slotIds: [],
    cost: {
      ...cost,
      drawnTriangles,
      storedTriangles: drawnTriangles,
      storedBytes: 12_000,
      drawGroups: 1,
    },
  })
  const node = ItemNode.parse({
    ...catalogNode(catalog),
    source: {
      kind: 'script',
      script: 'c'.repeat(64),
      artifact: 'a'.repeat(64),
      manifest: {
        triangles: 9000,
        bounds: catalog.bounds,
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: cost,
          lod1: mesh('b', 2000),
          lod2: mesh('d', 300),
        },
      },
    },
  })
  const lods = node.source!.manifest.lods!
  const first = (pixels: number) =>
    ([0, 1, 2] as const).map((level) => firstLevel(node, level, pixels))
  expect(first(300)).toEqual([1, 1, 2])
  expect(first(25)).toEqual([1, 1, 2])
  expect(first(23)).toEqual([1, 2, 2])
  expect(first(15)).toEqual([2, 2, 2])
  // Fewer than 129 triangles, or 40 times fewer than the full model, read as blocks sooner.
  for (const triangles of [128, 224]) {
    lods.lod2 = mesh('d', triangles)
    expect(first(23)).toEqual([1, 1, 2])
    expect(first(19)).toEqual([1, 2, 2])
  }
  lods.lod2 = mesh('d', 300)
  // An item with lights is not tiered, yet a lighter mesh can still stand in for it.
  node.asset.interactive = { controls: [], effects: [] }
  expect(itemVisualUrls(node)).toBeUndefined()
  expect(itemTierMesh(node, 0, 300)?.key).toBe('b'.repeat(64))
  expect(itemTierMesh(node, 0, 5)?.key).toBe('d'.repeat(64))
  lods.lod2 = { kind: 'reuse', level: 1 }
  expect(first(5)).toEqual([1, 1, 2])
  // A dummy box is no silhouette.
  lods.lod1 = { kind: 'reuse', level: 0 }
  lods.lod2 = mesh('d', 12)
  expect(firstLevel(node, 0, 5)).toBe(0)
  lods.lod1 = mesh('b', 2000)
  lods.lod2 = mesh('d', 300)
  lods.lod0.storedBytes = 128 * 1024
  expect(firstLevel(node, 0, 300)).toBe(0)
  const flat = catalogNode({ ...catalog, far: { ...catalog.far, proxy: true } })
  expect(firstLevel(flat, 0, 5)).toBe(1)
  expect(firstLevel(catalogNode(catalog), 0, 5)).toBe(2)
  expect(firstLevel(catalogNode(catalog), 0, 300)).toBe(1)
})

test('an item is ranked where it stands: its own pose and scale, in its parent frame', () => {
  const node = ItemNode.parse({
    id: 'item_sphere',
    position: [2, 0, 0],
    rotation: [0, Math.PI / 2, 0],
    scale: [2, 1, 1],
    asset: {
      id: 'bench',
      name: 'Bench',
      category: 'seating',
      thumbnail: '',
      src: '/bench.glb',
      dimensions: [2, 1, 1],
    },
    source: {
      kind: 'script',
      artifact: 'a'.repeat(64),
      script: 'b'.repeat(64),
      manifest: { triangles: 12, bounds: { min: [0, 0, 0], max: [2, 1, 1] } },
    },
  })
  const parent = new Matrix4().makeTranslation(0, 10, 0)
  const sphere = itemLoadSphere(node, parent)
  expect(sphere.radius).toBeCloseTo(Math.hypot(4, 1, 1) / 2)
  // The centre (2, 0.5, 0.5) turned a quarter about Y, then placed.
  expect(sphere.center.toArray().map((v) => +v.toFixed(3))).toEqual([2.5, 10.5, -2])
  expect(itemLoadSphere(node).center.y).toBeCloseTo(0.5)
})

test('the adapter names each mesh once and gives the loader the placement it was asked for', () => {
  const node = catalogNode({ ...catalog, far: undefined })
  const { bounds, lods, mesh } = itemTiers(node)!
  expect(bounds()).toEqual({ min: [-2, 2, 0], max: [6, 4, 6] })
  expect(lods).toBeUndefined()
  expect(mesh(2)?.key).toBe(mesh(1)!.key)
  // The placement may have been edited since its level was chosen: only the file is the tier's.
  const edited = { ...node, slots: { seat: 'library:wood' } } as ItemNode
  const placed = mesh(1)!.load(edited)
  expect(placed).toEqual({ ...edited, asset: { ...edited.asset, src: mesh(1)!.file } })
  expect(itemTiers(catalogNode())).toBeNull()
  // A level that draws nothing has no mesh to load.
  expect(itemTiers(catalogNode({ ...catalog, cullFar: true }))!.mesh(2)).toBeNull()
})
