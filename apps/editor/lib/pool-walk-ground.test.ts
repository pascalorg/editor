import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  createTerrainField,
  encodeTerrainField,
  LevelNode,
  loadPlugin,
  nodeRegistry,
  SiteNode,
  SlabNode,
  sceneRegistry,
  TerrainTileNode,
  useScene,
} from '@pascal-app/core'
import { exportSceneToGlb } from '@pascal-app/editor'
import { builtinPlugin } from '@pascal-app/nodes'
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import { poolPlugin } from '@pascal-app/plugin-pool'
import {
  buildFirstPersonColliderWorldFromRegistry,
  buildGlbColliderWorld,
  generateSlabGeometry,
} from '@pascal-app/viewer'
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  Raycaster,
  Vector3,
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { PoolNode } from '../../../node_modules/@pascal-app/plugin-pool/src/core/schema'
import { syncPoolGroundOpenings } from '../../../node_modules/@pascal-app/plugin-pool/src/design/opening-sync'
import { withPoolWalk } from './pool-walk'

// A pit and a pool side by side in a building over the ground, which is there as it is drawn: each
// opens it where its own floor lies under it, in the walk here and in that of the published scene.

const { FileReader } = globalThis
const restoreRegistry = nodeRegistry._snapshot()
const before = useScene.getState()

/** Bun has no FileReader; the exporter reads its own blobs with one. */
class BlobReader {
  result?: ArrayBuffer
  onloadend?: () => void
  async readAsArrayBuffer(blob: Blob) {
    this.result = await blob.arrayBuffer()
    this.onloadend?.()
  }
}
beforeEach(async () => {
  globalThis.FileReader = BlobReader as never
  for (const definition of builtinPlugin.nodes ?? [])
    if (['slab', 'terrain-tile'].includes(definition.kind) && !nodeRegistry.has(definition.kind))
      nodeRegistry._register(definition as never)
  await loadPlugin(withPoolWalk(poolPlugin))
})
afterEach(() => {
  globalThis.FileReader = FileReader
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState(before, true)
})

type Point = [number, number]
const rect = (x0: number, z0: number, x1: number, z1: number): Point[] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const DEPTH = 1.35
const PIT: Point = [5.5, 7.5]
const POOL: Point = [2, 2]

function mount(y: number, degrees: number, height: number) {
  const field = (origin: Point) => {
    const made = createTerrainField({ origin, cols: 65, rows: 65, spacing: 0.5 })
    made.heights.fill(height / made.step)
    return encodeTerrainField(made).heights
  }
  const site = SiteNode.parse({
    id: 'site_a',
    terrainVersion: 2,
    polygon: { type: 'polygon', points: rect(-16, -16, 16, 16) },
  })
  const tiles = [-1, 0].flatMap((ix) =>
    [-1, 0].map((iz) =>
      TerrainTileNode.parse({
        id: `terrain-tile_${ix + 1}${iz + 1}`,
        parentId: site.id,
        ix,
        iz,
        heights: field([ix * 32, iz * 32]),
      }),
    ),
  )
  const building = BuildingNode.parse({
    id: 'building_a',
    parentId: site.id,
    position: [-6, y, -5],
    rotation: [0, (degrees * Math.PI) / 180, 0],
  })
  const level = LevelNode.parse({ id: 'level_a', parentId: building.id, level: 0 })
  const pit = SlabNode.parse({
    id: 'slab_pit',
    parentId: level.id,
    polygon: rect(4, 6, 7, 9),
    recessed: true,
    elevation: -1.2,
  })
  const pool = PoolNode.parse({
    id: 'pool_a',
    parentId: level.id,
    shape: 'custom',
    polygon: rect(-1, -1, 1, 1),
    position: [POOL[0], 0, POOL[1]],
    depth: DEPTH,
  }) as unknown as AnyNode
  const list = [site, ...tiles, building, level, pit, pool] as AnyNode[]
  const byId = (nodes: AnyNode[]) => Object.fromEntries(nodes.map((node) => [node.id, node]))
  const helpers = syncPoolGroundOpenings(byId(list) as never).create as AnyNode[]
  expect(helpers).toHaveLength(1)
  const all = [...list, ...helpers]
  const nodes = byId(
    all.map((node) => {
      const children = all.filter(({ parentId }) => parentId === node.id).map(({ id }) => id)
      return children.length ? ({ ...node, children } as AnyNode) : node
    }),
  )
  useScene.setState({ nodes, installedPlugins: [poolPlugin.id] } as never)

  const scene = new Group()
  const ground = createBuiltinGeometryBuilder(nodes)
  const drawn = (geometry: BufferGeometry, name = '') =>
    Object.assign(new Mesh(geometry, new MeshStandardMaterial()), { name })
  for (const node of Object.values(nodes)) {
    const root = new Group()
    if (node.type === 'terrain-tile')
      for (const { positions, normals, indices } of ground(node)?.parts ?? []) {
        const geometry = new BufferGeometry()
        geometry.setAttribute('position', new BufferAttribute(positions, 3))
        geometry.setAttribute('normal', new BufferAttribute(normals!, 3))
        geometry.setIndex(new BufferAttribute(indices!, 1))
        root.add(drawn(geometry))
      }
    if (node.type === 'building') {
      root.position.fromArray(node.position)
      root.rotation.set(...(node.rotation as [number, number, number]))
    }
    if (node.id === pit.id) {
      root.position.y = pit.elevation
      root.add(drawn(generateSlabGeometry(pit, { walls: [], siblingSlabs: [] })))
    }
    if (node.id === pool.id) {
      root.position.set(POOL[0], 0, POOL[1])
      const floor = new PlaneGeometry(2, 2).rotateX(-Math.PI / 2).translate(0, -DEPTH, 0)
      root.add(drawn(floor, 'pool-shell-floor'))
    }
    sceneRegistry.nodes.set(node.id, root)
    sceneRegistry.byType[node.type]?.add(node.id)
  }
  for (const node of Object.values(nodes))
    (sceneRegistry.nodes.get(node.parentId ?? '') ?? scene).add(sceneRegistry.nodes.get(node.id)!)
  scene.updateMatrixWorld(true)
  return scene
}

type World = { mesh: Mesh; dispose: () => void }
const live = async (): Promise<World> => buildFirstPersonColliderWorldFromRegistry()!
const published = async (scene: Group): Promise<World> => {
  const file = await exportSceneToGlb(scene, useScene.getState().nodes, { purpose: 'viewer' })
  return buildGlbColliderWorld((await new GLTFLoader().parseAsync(file, '')).scene)!
}

/** What a ray down from `from` meets over the pit, the pool, the lawn and the places as they are said. */
async function read(
  [y, degrees, height]: [number, number, number],
  build: (scene: Group) => Promise<World>,
  from: number,
) {
  const scene = mount(y, degrees, height)
  const building = sceneRegistry.nodes.get('building_a')!
  const placed = ([x, z]: Point): Point => {
    const at = building.localToWorld(new Vector3(x, 0, z))
    return [at.x, at.z]
  }
  const world = await build(scene)
  const under = ([x, z]: Point) =>
    new Raycaster(new Vector3(x, from, z), new Vector3(0, -1, 0)).intersectObject(
      world.mesh,
      false,
    )[0]?.point.y ?? Number.NaN
  const heights = {
    pit: under(placed(PIT)),
    pool: under(placed(POOL)),
    lawn: under([-14, -14]),
    round: under(placed([2, 5])),
    unplaced: under(POOL),
  }
  world.dispose()
  return Object.fromEntries(
    Object.entries(heights).map(([place, at]) => [place, Math.round(at * 1e3) / 1e3 + 0]),
  )
}

describe.each([
  ['live', live],
  ['published', published],
] as const)('the walk over drawn tiles: %s', (_, build) => {
  test.each([0, 45, 90])('a building 0.45 m up, turned %d°, leaves the lawn at 0', async (turn) => {
    expect(await read([0.45, turn, 0], build, 20)).toEqual({
      pit: -0.75,
      pool: -0.9,
      lawn: 0,
      round: 0,
      unplaced: 0,
    })
  })

  test.each([0, 45, 90])('one 2 m up, turned %d°, opens none of the ground', async (turn) => {
    expect(await read([2, turn, 0], build, 20)).toMatchObject({ pit: 0.8, pool: 0.65, lawn: 0 })
    expect(await read([2, turn, 0], build, 0.25)).toEqual({
      pit: 0,
      pool: 0,
      lawn: 0,
      round: 0,
      unplaced: 0,
    })
  })

  test.each([0, 45, 90])('but for ground that stands over both, turned %d°', async (turn) => {
    expect(await read([2, turn, 3], build, 20)).toEqual({
      pit: 0.8,
      pool: 0.65,
      lawn: 3,
      round: 3,
      unplaced: 3,
    })
  })
})
