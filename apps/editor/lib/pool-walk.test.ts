import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  cloneLevelSubtree,
  cloneSceneGraph,
  loadPlugin,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { exportSceneToGlb } from '@pascal-app/editor'
import { poolPlugin } from '@pascal-app/plugin-pool'
import {
  buildFirstPersonColliderWorldFromRegistry,
  buildGlbColliderWorld,
  type GroundOpeningContext,
  type ViewerContribution,
} from '@pascal-app/viewer'
import { BoxGeometry, Group, Mesh, PlaneGeometry, Raycaster, Vector3 } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { PoolNode } from '../../../node_modules/@pascal-app/plugin-pool/src/core/schema'
import { syncPoolGroundOpenings } from '../../../node_modules/@pascal-app/plugin-pool/src/design/opening-sync'
import { withPoolWalk } from './pool-walk'

const restoreRegistry = nodeRegistry._snapshot()
afterEach(() => {
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [], installedPlugins: [] })
})

const HALF = 3
const DEPTH = 1.35
const square = (half: number): Array<[number, number]> => [
  [-half, -half],
  [half, -half],
  [half, half],
  [-half, half],
]
const level = { id: 'level_a', type: 'level', object: 'node', level: 0, children: [] }
const site = { id: 'site_a', type: 'site', object: 'node', visible: true, children: [] }

/** The slab as the plugin writes it: `opening-sync.ts`, `buildPoolGroundOpeningSlab`. */
const helper = (owner: string) => ({
  id: 'slab_pool-ground-a',
  type: 'slab',
  object: 'node',
  shapeSource: { kind: 'native', recipeId: 'slab' },
  parentId: level.id,
  visible: true,
  children: [],
  polygon: square(HALF),
  holes: [square(HALF + 0.025)],
  elevation: -0.02,
  recessed: true,
  metadata: { poolGroundOpeningFor: owner },
})

function mount(node: { id: string; type: string }, ...meshes: Mesh[]) {
  const root = new Group()
  for (const mesh of meshes) root.add(mesh)
  root.updateMatrixWorld(true)
  sceneRegistry.nodes.set(node.id, root)
  sceneRegistry.byType[node.type]!.add(node.id)
  return root
}
const surface = (name: string, y: number) =>
  Object.assign(new Mesh(new PlaneGeometry(6, 6).rotateX(-Math.PI / 2).translate(0, y, 0)), {
    name,
  })

/** Bun has no FileReader; the exporter reads its own blobs with one. */
class BlobReader {
  result?: ArrayBuffer
  onloadend?: () => void
  async readAsArrayBuffer(blob: Blob) {
    this.result = await blob.arrayBuffer()
    this.onloadend?.()
  }
}

/** The world of the walk in a published scene: written to a file, and read back from it. */
async function published(scene: Group) {
  const { nodes } = useScene.getState()
  const reader = globalThis.FileReader
  globalThis.FileReader = BlobReader as unknown as typeof FileReader
  try {
    const file = await exportSceneToGlb(scene, nodes, { purpose: 'viewer' })
    return buildGlbColliderWorld((await new GLTFLoader().parseAsync(file, '')).scene)!
  } finally {
    globalThis.FileReader = reader
  }
}

type World = { mesh: Mesh; dispose: () => void }
const live = async (): Promise<World> => buildFirstPersonColliderWorldFromRegistry()!

/** What a walker stands on over the middle of the basin. */
async function floorIn(
  type: string,
  owner: string,
  id: string,
  build: (scene: Group) => Promise<World> = live,
) {
  await loadPlugin(withPoolWalk(poolPlugin))
  const basin = { id, type, object: 'node', visible: true, parentId: level.id, children: [] }
  const nodes = [site, level, helper(owner), basin] as unknown as AnyNode[]
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    installedPlugins: [poolPlugin.id],
  })
  const [ground, storey] = [site, level].map((node) => mount(node))
  const drawn = mount(
    basin,
    surface('pool-shell-floor', -DEPTH),
    surface('pool-water', -0.1),
    surface('waterfall-receiving-water', -0.1),
    surface('waterfall-bubble-cloud-mist', -0.1),
    new Mesh(new BoxGeometry(0.2, DEPTH, 6).translate(HALF + 0.1, -DEPTH / 2, 0)),
  )
  const scene = new Group().add(ground!.add(storey!.add(drawn)))
  const world = await build(scene)
  const ray = new Raycaster(new Vector3(0.3, 20, 0.4), new Vector3(0, -1, 0))
  const floor = ray.intersectObject(world.mesh, false)[0]?.point.y
  world.dispose()
  return floor
}

/** A basin of 3 m in a building moved and turned, its opening as the plugin itself keeps it. */
async function movedPool(degrees: number, build: (scene: Group) => Promise<World>) {
  await loadPlugin(withPoolWalk(poolPlugin))
  const building = {
    id: 'building_a',
    type: 'building',
    object: 'node',
    visible: true,
    parentId: site.id,
    children: [level.id],
    position: [8, 0, -6],
    rotation: [0, (degrees * Math.PI) / 180, 0],
  }
  const storey = { ...level, visible: true, parentId: building.id }
  const pool = PoolNode.parse({
    id: 'pool_a',
    parentId: level.id,
    shape: 'custom',
    polygon: square(1.5),
    position: [4, 0, 3],
  })
  // A second Site lies 10 m under the first, with nothing of its own on it.
  const other = { ...site, id: 'site_b' }
  const list = [{ ...site, children: [building.id] }, building, storey, pool, other]
  const byId = (nodes: object[]) =>
    Object.fromEntries(nodes.map((node) => [(node as AnyNode).id, node as AnyNode]))
  const { create } = syncPoolGroundOpenings(byId(list) as never)
  expect(create).toHaveLength(1)
  // The ground is open over the walls of the basin too: half the side of the square it is opened in.
  const [from, to] = create[0]!.polygon as [number, number][]
  const half = Math.hypot(to![0] - from![0], to![1] - from![1]) / 2
  expect(half).toBeGreaterThanOrEqual(1.5)
  useScene.setState({
    nodes: byId([...list, ...create]),
    installedPlugins: [poolPlugin.id],
  })
  const floor = new Mesh(new PlaneGeometry(3, 3).rotateX(-Math.PI / 2).translate(0, -DEPTH, 0))
  const [ground, house, plan, basin] = [
    mount(list[0]!),
    mount(building),
    mount(storey),
    mount(pool, Object.assign(floor, { name: 'pool-shell-floor' })),
  ]
  const below = mount(other)
  below.position.y = -10
  house.position.set(8, 0, -6)
  house.rotation.y = (degrees * Math.PI) / 180
  basin.position.set(4, 0, 3)
  const scene = new Group().add(ground.add(house.add(plan.add(basin))), below)
  scene.updateMatrixWorld(true)
  const world = await build(scene)
  const under = ({ x, z }: Vector3, from = 20) =>
    new Raycaster(new Vector3(x, from, z), new Vector3(0, -1, 0)).intersectObject(
      world.mesh,
      false,
    )[0]?.point.y
  const at = (x: number, z: number) => under(house.localToWorld(new Vector3(x, 0, z)))
  const read = {
    basin: [at(4, 3), ...square(1.4).map(([x, z]) => at(4 + x, 3 + z))],
    round: square(half + 0.05).map(([x, z]) => at(4 + x, 3 + z)),
    unplaced: under(new Vector3(4, 0, 3)),
    otherSite: under(house.localToWorld(new Vector3(4, 0, 3)), -5),
  }
  world.dispose()
  return read
}

describe('the pool plugin, as this app registers it', () => {
  test('a pool opens the ground of its own Site, and not that of another over the same place', async () => {
    const { basin, otherSite } = await movedPool(45, live)
    expect(basin[0]).toBeCloseTo(-DEPTH, 4)
    expect(otherSite).toBeCloseTo(-10, 4)
  })

  test.each(
    [0, 45, 90].flatMap((degrees) => [
      [degrees, 'here', live] as const,
      [degrees, 'in the published scene', published] as const,
    ]),
  )(
    'a pool is open where its building puts it, moved and turned %d°: %s',
    async (degrees, _, build) => {
      const { basin, round, unplaced } = await movedPool(degrees, build)
      for (const floor of basin) expect(floor).toBeCloseTo(-DEPTH, 4)
      for (const ground of [...round, unplaced]) expect(ground).toBeCloseTo(0, 4)
    },
  )

  test('a walker stands on the floor of a pool, and not on its water or the ground over it', async () => {
    expect(await floorIn('pool:pool', 'pool_a', 'pool_a')).toBeCloseTo(-DEPTH, 4)
  })

  test('nor in the published scene', async () => {
    expect(await floorIn('pool:pool', 'pool_a', 'pool_a', published)).toBeCloseTo(-DEPTH, 4)
  })

  test('and on that of a channel between two pools', async () => {
    const id = 'pool-spillover_a'
    expect(await floorIn('pool:spillover', `pool-connection:${id}`, id)).toBeCloseTo(-DEPTH, 4)
  })

  test('the slab of another pool opens nothing, nor one whose pool is not drawn yet', () => {
    const { nodes } = withPoolWalk(poolPlugin)
    const pool = nodes!.find(({ kind }) => kind === 'pool:pool')!
    const { groundOpenings } = pool.extensions!['pascal:viewer'] as ViewerContribution
    const node = { id: 'pool_a', type: 'pool:pool', parentId: level.id } as never
    const openings = (owner: string, bottom: number | null, more: object = {}) => {
      const slab = { ...helper(owner), metadata: { poolGroundOpeningFor: owner, ...more } }
      const context = { nodes: { [slab.id]: slab }, levelY: () => 0, bottomOf: () => bottom }
      return [...groundOpenings!(node, context as unknown as GroundOpeningContext)]
    }
    expect(openings('pool_a', -DEPTH)).toEqual([{ outline: square(HALF), floor: -DEPTH }])
    expect(openings('pool_b', -DEPTH)).toEqual([])
    expect(openings('pool_a', null)).toEqual([])
    // Only the one field says whose it is, and all of it does.
    expect(openings('pool_b', -DEPTH, { copiedFrom: 'pool_a' })).toEqual([])
    expect(openings('other:pool_a', -DEPTH)).toEqual([])
    expect(openings('pool-connection:pool_a', -DEPTH)).toHaveLength(1)
  })

  test('cloning a scene remaps both plain and pool-connection ground-opening owners', async () => {
    const wrapped = withPoolWalk(poolPlugin)
    await loadPlugin(wrapped)
    const poolNode = {
      id: 'pool_a',
      type: 'pool:pool',
      object: 'node',
      visible: true,
      parentId: level.id,
      children: [],
    }
    const jointNode = {
      id: 'pool-spillover_a',
      type: 'pool:spillover',
      object: 'node',
      visible: true,
      parentId: level.id,
      children: [],
    }
    const poolSlab = { ...helper('pool_a'), id: 'slab_pool_a' }
    const jointSlab = {
      ...helper('pool-connection:pool-spillover_a'),
      id: 'slab_joint_a',
    }
    const levelWithKids = {
      ...level,
      parentId: site.id,
      children: [poolNode.id, jointNode.id, poolSlab.id, jointSlab.id],
    }
    const siteWithLevel = { ...site, children: [level.id] }
    const graph = Object.fromEntries(
      [siteWithLevel, levelWithKids, poolNode, jointNode, poolSlab, jointSlab].map((n) => [
        n.id,
        n,
      ]),
    ) as unknown as Record<AnyNodeId, AnyNode>

    const { nodes: cloned } = cloneSceneGraph({
      nodes: graph,
      rootNodeIds: [site.id as AnyNodeId],
    })
    const list = Object.values(cloned)
    const clonedPool = list.find((n) => n.type === 'pool:pool')!
    const clonedJoint = list.find((n) => n.type === 'pool:spillover')!
    expect(clonedPool.id).not.toBe('pool_a')
    expect(clonedJoint.id).not.toBe('pool-spillover_a')
    const clonedOwners = list
      .filter((n) => n.type === 'slab')
      .map((n) => (n.metadata as Record<string, unknown>).poolGroundOpeningFor)
      .sort()
    expect(clonedOwners).toEqual([clonedPool.id, `pool-connection:${clonedJoint.id}`].sort())

    const poolDef = wrapped.nodes!.find(({ kind }) => kind === 'pool:pool')!
    const jointDef = wrapped.nodes!.find(({ kind }) => kind === 'pool:spillover')!
    const ctx = {
      nodes: cloned,
      levelY: () => 0,
      bottomOf: () => -DEPTH,
    } as unknown as GroundOpeningContext
    const poolOpenings = [
      ...(poolDef.extensions!['pascal:viewer'] as ViewerContribution).groundOpenings!(
        clonedPool,
        ctx,
      ),
    ]
    const jointOpenings = [
      ...(jointDef.extensions!['pascal:viewer'] as ViewerContribution).groundOpenings!(
        clonedJoint,
        ctx,
      ),
    ]
    expect(poolOpenings).toHaveLength(1)
    expect(jointOpenings).toHaveLength(1)

    const { clonedNodes } = cloneLevelSubtree(graph, level.id as AnyNodeId)
    const clonedLevelMap = Object.fromEntries(
      clonedNodes.map((n) => [n.id, n]),
    ) as unknown as Record<AnyNodeId, AnyNode>
    const levelPool = clonedNodes.find((n) => n.type === 'pool:pool')!
    const levelJoint = clonedNodes.find((n) => n.type === 'pool:spillover')!
    const levelCtx = {
      nodes: clonedLevelMap,
      levelY: () => 0,
      bottomOf: () => -DEPTH,
    } as unknown as GroundOpeningContext
    expect([
      ...(poolDef.extensions!['pascal:viewer'] as ViewerContribution).groundOpenings!(
        levelPool,
        levelCtx,
      ),
    ]).toHaveLength(1)
    expect([
      ...(jointDef.extensions!['pascal:viewer'] as ViewerContribution).groundOpenings!(
        levelJoint,
        levelCtx,
      ),
    ]).toHaveLength(1)
  })
})
