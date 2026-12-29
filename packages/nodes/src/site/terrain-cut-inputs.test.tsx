import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  createTerrainField,
  encodeTerrainField,
  persistedTerrainFieldOf,
  type Ring,
  SiteNode,
  TERRAIN_TILE_SIZE,
  TerrainTileNode,
} from '@pascal-app/core'
import { type BufferGeometry, type Mesh, MeshBasicMaterial } from 'three'
import type { GroundCutFaceSpec } from './ramp-cut-faces'
import { tileCutKeys } from './terrain-cut-inputs'
import type { TerrainGroundPresentation } from './terrain-ground-mesh'
import { TerrainTileClusterController } from './terrain-tile-clusters'

const { requestAnimationFrame, cancelAnimationFrame } = globalThis
beforeAll(() => {
  Object.assign(globalThis, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} })
})
afterAll(() => {
  Object.assign(globalThis, { requestAnimationFrame, cancelAnimationFrame })
})

const square = (x: number, z: number, size = 4): Ring => [
  [x, z],
  [x + size, z],
  [x + size, z + size],
  [x, z + size],
]
const SIDE = 12
const cutAt = (ring: Ring, bottom: number): GroundCutFaceSpec => ({
  ring,
  structureAt: () => ({ top: 0, bottom }),
})

function curvedSite() {
  const tiles = Array.from({ length: SIDE * SIDE }, (_, i) => {
    const [ix, iz] = [i % SIDE, Math.floor(i / SIDE)]
    const field = createTerrainField({
      origin: [ix * TERRAIN_TILE_SIZE, iz * TERRAIN_TILE_SIZE],
      cols: 65,
      rows: 65,
      spacing: 0.5,
    })
    for (let v = 0; v < field.heights.length; v++) field.heights[v] = (v * 7) % 40
    return TerrainTileNode.parse({
      id: `terrain-tile_cut_${ix}_${iz}`,
      parentId: 'site_cut',
      ix,
      iz,
      level: 0,
      step: field.step,
      heights: encodeTerrainField(field).heights,
    })
  })
  const points = square(0, 0, SIDE * TERRAIN_TILE_SIZE)
  const site = SiteNode.parse({
    id: 'site_cut',
    children: tiles.map(({ id }) => id),
    polygon: { type: 'polygon', points },
  })
  const nodes = Object.fromEntries([site, ...tiles].map((node) => [node.id, node]))
  return { site, tiles, field: persistedTerrainFieldOf(site, nodes)! }
}

const { site, tiles, field } = curvedSite()
const surface = new MeshBasicMaterial()
const veil = new MeshBasicMaterial()

function ground() {
  const controller = new TerrainTileClusterController()
  const sync = (holes: Ring[], cuts: GroundCutFaceSpec[] = []) => {
    const inputs = {
      siteId: site.id,
      field,
      material: surface,
      veil,
      holes,
      cuts,
      polygon: site.polygon.points,
      visible: true,
      showSkirt: false,
      tiles,
    } satisfies TerrainGroundPresentation
    controller.syncInputs(inputs, surface, veil, true, null)
    return controller.pendingCount
  }
  const geometries = () =>
    new Map(
      controller.group.children
        .filter(({ name }) => name.startsWith('terrain-cluster:'))
        .map((mesh) => [mesh.name, (mesh as Mesh).geometry] as const),
    )
  return { controller, sync, geometries }
}

const contents = (geometries: Map<string, BufferGeometry>) =>
  [...geometries.keys()].sort().map((name) => {
    const { index, attributes } = geometries.get(name)!
    return [name, index!.array, attributes.position!.array, attributes.normal!.array]
  })

test('an opening rebuilds the tiles it reaches, and the ground is the one built from nothing', () => {
  const edited = ground()
  expect(edited.sync([])).toBe(tiles.length)
  edited.controller.flushAll()

  const inside = square(10, 10)
  const steps: [string, Ring[], GroundCutFaceSpec[], number][] = [
    ['opened in one tile', [inside], [], 1],
    ['the same points in new arrays', [square(10, 10)], [], 0],
    ['cut faces beside it', [inside], [cutAt(inside, -2)], 1],
    ['a second one across four tiles', [inside, square(94, 94)], [cutAt(inside, -2)], 5],
    // Its edge lies on the seam: the tile beyond is touched too.
    ['moved against the seam', [square(28, 10)], [], 2 + 4],
    ['closed', [], [], 2],
  ]
  try {
    for (const [what, holes, cuts, rebuilt] of steps) {
      const before = edited.geometries()
      expect(edited.sync(holes, cuts), what).toBe(rebuilt)
      edited.controller.flushAll()
      const after = edited.geometries()
      const copied = [...after].filter(([name, geometry]) => before.get(name) !== geometry)
      expect(copied.length, what).toBeLessThan(after.size)
      if (!rebuilt) expect(copied, what).toHaveLength(0)

      const fresh = ground()
      fresh.sync(holes, cuts)
      fresh.controller.flushAll()
      expect(contents(after), what).toEqual(contents(fresh.geometries()))
      fresh.controller.dispose()
    }
  } finally {
    edited.controller.dispose()
  }
})

test('cut faces away from every opening of a tile are not among its inputs', () => {
  const [near, far] = [square(2, 2), square(200, 200)]
  const tile = { ix: 0, iz: 0 }
  const kept = cutAt(near, -1)
  const key = (cuts: GroundCutFaceSpec[]) => tileCutKeys([near, far], cuts, 2)(tile)
  expect(key([kept, cutAt(far, -1)])).toBe(key([kept, cutAt(far, -3)]))
  expect(key([kept])).not.toBe(key([cutAt(near, -1)]))
  expect(tileCutKeys([far], [kept], 2)(tile)).toBe('')
})
