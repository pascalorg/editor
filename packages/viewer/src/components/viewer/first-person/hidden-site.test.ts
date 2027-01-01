import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  createTerrainField,
  encodeTerrainField,
  LevelNode,
  nodeRegistry,
  SiteNode,
  SlabNode,
  sceneRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { Box3, BoxGeometry, type BufferGeometry, Mesh, Vector3 } from 'three'
import {
  floorUnder,
  mount,
  register,
  releaseWorlds,
  setNodes,
  square,
  walk,
  worlds,
} from './__tests__/walk-world.fixture'

const restoreRegistry = nodeRegistry._snapshot()
afterEach(() => {
  releaseWorlds()
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [] })
})

const SITE = { id: 'site_a', children: ['building_a', 'hedge_a'], visible: false } as const
const hedge = { id: 'hedge_a', type: 'hedge', object: 'node', parentId: SITE.id, children: [] }

/** A house with a floor of 4 by 4 m at 0.5 m and a wall, and a hedge past it, on a Site. */
function scene(site: AnyNode, houseShown = true) {
  const ids = { building: 'building_a', level: 'level_a', slab: 'slab_a', wall: 'wall_a' } as const
  const nodes = [
    site,
    BuildingNode.parse({
      id: ids.building,
      parentId: site.id,
      children: [ids.level],
      visible: houseShown,
    }),
    // Above the grade, so that it has no fallback floor of its own.
    LevelNode.parse({ id: ids.level, parentId: ids.building, children: [ids.slab, ids.wall] }),
    SlabNode.parse({ id: ids.slab, parentId: ids.level, polygon: square(2), elevation: 0.5 }),
    WallNode.parse({ id: ids.wall, parentId: ids.level, start: [-2, -1.5], end: [2, -1.5] }),
    hedge as unknown as AnyNode,
  ]
  const shapes: Record<string, BufferGeometry> = {
    [ids.slab]: new BoxGeometry(4, 0.2, 4).translate(0, 0.4, 0),
    [ids.wall]: new BoxGeometry(4, 2.5, 0.2).translate(0, 1.75, -1.5),
  }
  setNodes(...nodes)
  for (const node of nodes) mount(node, ...(shapes[node.id] ? [new Mesh(shapes[node.id])] : []))
}

beforeEach(() => {
  register('slab', 'structure', SlabNode)
  register('wall', 'structure', WallNode)
  register(
    'hedge',
    'site',
    { parse: (node: unknown) => node },
    {
      walkObstacles: () => [
        {
          bounds: new Box3(new Vector3(-2, 0, 5), new Vector3(2, 2, 6)),
          surface: false,
          *extract() {
            yield true
            const block = new BoxGeometry(4, 2, 1).toNonIndexed().translate(0, 1, 5.5)
            block.deleteAttribute('uv')
            return block
          },
        },
      ],
    },
  )
})

const flat = createTerrainField({ cols: 33, rows: 33, spacing: 1, origin: [-16, -16] })
const sites = [
  ['flat', {}],
  ['sculpted', { terrain: encodeTerrainField(flat) }],
] as const

describe.each(worlds)('a hidden Site, in the %s world', (_, world) => {
  test.each(sites)('%s, takes away its own ground and nothing that stands on it', (__, ground) => {
    scene(SiteNode.parse({ ...SITE, ...ground }))
    const all = world()
    expect(floorUnder(all, 0, 0, 1.5)).toBeCloseTo(0.5, 4)
    expect(walk(all, [0, 0], [0, -3], 0.5).z).toBeCloseTo(-1.15, 1)
    expect(floorUnder(all, 0, 5.5)).toBeCloseTo(2, 4)
    // Past the house there was only the ground.
    expect(floorUnder(all, 8, 8)).toBeUndefined()
  })

  test('what is hidden itself on it stays out, and a Site that is shown has its ground', () => {
    scene(SiteNode.parse(SITE), false)
    expect(floorUnder(world(), 0, 0, 1.5)).toBeUndefined()
    releaseWorlds()
    scene(SiteNode.parse({ ...SITE, visible: true }))
    expect(floorUnder(world(), 8, 8)).toBeCloseTo(0, 4)
  })
})
