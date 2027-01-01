import { afterEach, describe, expect, test } from 'bun:test'
import { type AnyNode, loadPlugin, nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
import { poolPlugin } from '@pascal-app/plugin-pool'
import {
  buildFirstPersonColliderWorldFromRegistry,
  type GroundOpeningContext,
  type ViewerContribution,
} from '@pascal-app/viewer'
import { BoxGeometry, Group, Mesh, PlaneGeometry, Raycaster, Vector3 } from 'three'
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
}
const surface = (name: string, y: number) =>
  Object.assign(new Mesh(new PlaneGeometry(6, 6).rotateX(-Math.PI / 2).translate(0, y, 0)), {
    name,
  })

/** What a walker stands on over the middle of the basin. */
async function floorIn(type: string, owner: string, id: string) {
  await loadPlugin(withPoolWalk(poolPlugin))
  const basin = { id, type, object: 'node', visible: true, parentId: level.id, children: [] }
  const nodes = [site, level, helper(owner), basin] as unknown as AnyNode[]
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    installedPlugins: [poolPlugin.id],
  })
  for (const node of [site, level]) mount(node)
  mount(
    basin,
    surface('pool-shell-floor', -DEPTH),
    surface('pool-water', -0.1),
    surface('waterfall-receiving-water', -0.1),
    surface('waterfall-bubble-cloud-mist', -0.1),
    new Mesh(new BoxGeometry(0.2, DEPTH, 6).translate(HALF + 0.1, -DEPTH / 2, 0)),
  )
  const world = buildFirstPersonColliderWorldFromRegistry()!
  const ray = new Raycaster(new Vector3(0.3, 20, 0.4), new Vector3(0, -1, 0))
  const floor = ray.intersectObject(world.mesh, false)[0]?.point.y
  world.dispose()
  return floor
}

describe('the pool plugin, as this app registers it', () => {
  test('a walker stands on the floor of a pool, and not on its water or the ground over it', async () => {
    expect(await floorIn('pool:pool', 'pool_a', 'pool_a')).toBeCloseTo(-DEPTH, 4)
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
})
