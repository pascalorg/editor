import { afterEach, expect, test } from 'bun:test'
import {
  createTerrainField,
  encodeTerrainField,
  persistedTerrainFieldOf,
  SiteNode,
  TERRAIN_TILE_SIZE,
  TerrainTileNode,
} from '@pascal-app/core'
import { BufferAttribute, BufferGeometry, type Mesh, MeshBasicMaterial, Vector3 } from 'three'
import { TerrainTileClusterController } from './terrain-ground-surface'
import { RestingGeometry } from './terrain-resting-geometry'

const SIDE = 8
const SIZE = SIDE * TERRAIN_TILE_SIZE
const near = { position: new Vector3(SIZE / 2, 5, SIZE / 2) }
const far = { position: new Vector3(SIZE + 400, 5, SIZE / 2) }
const material = new MeshBasicMaterial()

function makeTile(ix: number, iz: number, lift = 0) {
  const field = createTerrainField({
    origin: [ix * TERRAIN_TILE_SIZE, iz * TERRAIN_TILE_SIZE],
    cols: 65,
    rows: 65,
    spacing: 0.5,
  })
  for (let v = 0; v < field.heights.length; v++) field.heights[v] = ((v * 7) % 40) + lift
  return TerrainTileNode.parse({
    id: `terrain-tile_rest_${ix}_${iz}`,
    parentId: 'site_rest',
    ix,
    iz,
    level: 0,
    step: field.step,
    heights: encodeTerrainField(field).heights,
  })
}
const tiles = Array.from({ length: SIDE * SIDE }, (_, i) =>
  makeTile(i % SIDE, Math.floor(i / SIDE)),
)

function site(of: TerrainTileNode[]) {
  const node = SiteNode.parse({
    id: 'site_rest',
    children: of.map(({ id }) => id),
    polygon: {
      type: 'polygon',
      points: [
        [0, 0],
        [SIZE, 0],
        [SIZE, SIZE],
        [0, SIZE],
      ],
    },
  })
  const nodes = Object.fromEntries([node, ...of].map((entry) => [entry.id, entry]))
  return { node, field: persistedTerrainFieldOf(node, nodes)! }
}

const open: TerrainTileClusterController[] = []
afterEach(() => {
  for (const controller of open.splice(0)) controller.dispose()
})

function ground(of = tiles) {
  const controller = new TerrainTileClusterController()
  open.push(controller)
  const sync = (next: TerrainTileNode[]) => {
    const { node, field } = site(next)
    const inputs = {
      siteId: node.id,
      field,
      material,
      veil: material,
      holes: [],
      cuts: [],
      polygon: node.polygon.points,
      visible: true,
      showSkirt: false,
      tiles: next,
    }
    controller.syncInputs(inputs, material, material, true, null)
  }
  sync(of)
  controller.flushAll()
  const drawn = () =>
    controller.group.children
      .filter(({ name }) => name.startsWith('terrain-cluster:'))
      .map((mesh) => (mesh as Mesh).geometry)
  const look = (camera: typeof near, budget?: Parameters<typeof controller.stepFrame>[2]) => {
    controller.stepFrame(camera, Number.POSITIVE_INFINITY, budget)
    return drawn()
  }
  const contents = () => drawn().map(({ attributes }) => attributes.position!.array)
  return { controller, sync, drawn, look, contents }
}

const disposals = (geometries: BufferGeometry[]) => {
  let count = 0
  for (const geometry of geometries) geometry.addEventListener('dispose', () => count++)
  return () => count
}

test('a camera that comes back finds the dense ground it left, and charges no copy for it', () => {
  const { controller, drawn, look } = ground()
  const dense = drawn()
  const disposed = disposals(dense)
  const coarse = look(far)
  expect(coarse.some((geometry) => dense.includes(geometry))).toBe(false)
  expect(disposed()).toBe(0)

  const charged: string[] = []
  const back = look(near, { tryStart: (owner) => charged.push(owner) > 0 })
  expect(back).toEqual(dense)
  expect(back.every((geometry, i) => geometry === dense[i])).toBe(true)
  expect(charged).toEqual([])
  look(far)
  expect(look(near).every((geometry, i) => geometry === dense[i])).toBe(true)
  look(far)
  controller.dispose()
  expect(disposed()).toBe(dense.length)
})

test('a tile edited while its cluster is far away shows its new ground on return', () => {
  const { sync, look, contents, drawn } = ground()
  const dense = drawn()
  const disposed = disposals(dense)
  look(far)
  const edited = tiles.map((tile, i) => (i === 0 ? makeTile(0, 0, 90) : tile))
  sync(edited)
  look(near)
  // Only the cluster of that tile was dropped.
  expect(disposed()).toBe(1)
  expect(contents()).toEqual(ground(edited).contents())
})

test('a tile edited just before its cluster turns coarse does not come back as it was', () => {
  const { sync, look, contents } = ground()
  const edited = tiles.map((tile, i) => (i === 0 ? makeTile(0, 0, 90) : tile))
  sync(edited)
  // The build and the switch fall in one frame, so the dense tier drawn until now is the old one.
  look(far)
  look(near)
  expect(contents()).toEqual(ground(edited).contents())
})

test('a stroke made while the dense ground waits its turn is not undone by it', () => {
  const { controller, sync, look, contents } = ground()
  look(far)
  const edited = tiles.map((tile, i) => (i === 0 ? makeTile(0, 0, 90) : tile))
  sync(edited)
  // The edited cluster comes first and finds no room to copy, so those behind it stay coarse.
  look(near, { tryStart: (owner) => owner !== 'terrain-upload' })
  const live = createTerrainField({ cols: 129, rows: 129, spacing: 2 })
  live.heights.fill(500)
  const patch = { col0: 0, row0: 0, cols: live.cols, rows: live.rows }
  controller.applyLiveTerrainUpdate(live, live, patch)
  look(near)
  const plain = ground(edited)
  const unstroked = plain.contents().map((positions) => positions.slice())
  plain.controller.applyLiveTerrainUpdate(live, live, patch)
  expect(plain.contents()).not.toEqual(unstroked)
  expect(contents()).toEqual(plain.contents())
})

test('what may rest is bounded, and what does not fit stays with its owner', () => {
  const resting = new RestingGeometry()
  const of = (mib: number) =>
    new BufferGeometry().setAttribute(
      'position',
      new BufferAttribute(new Float32Array((mib * 1024 ** 2) / 4), 1),
    )
  const [a, b, c] = [of(20), of(20), of(12)]
  const disposed = disposals([a, b, c])
  expect(resting.keep('a', a)).toBe(true)
  expect(resting.keep('b', b)).toBe(false)
  expect(resting.keep('c', c)).toBe(true)
  expect(disposed()).toBe(0)
  expect(resting.take('a')).toBe(a)
  expect(resting.take('a')).toBeUndefined()
  expect(resting.keep('b', b)).toBe(true)
  resting.clear()
  expect(disposed()).toBe(2)
})
