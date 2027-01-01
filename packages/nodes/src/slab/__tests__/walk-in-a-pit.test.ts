import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  LevelNode,
  nodeRegistry,
  SiteNode,
  SlabNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { buildFirstPersonColliderWorldFromRegistry } from '@pascal-app/viewer'
import { Group, type Mesh, Raycaster, Vector3 } from 'three'
import { slabDefinition } from '../definition'
import { buildSlabGeometry } from '../geometry'

const restoreRegistry = nodeRegistry._snapshot()
afterEach(() => {
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [] })
})

const square = (half: number): Array<[number, number]> => [
  [-half, -half],
  [half, -half],
  [half, half],
  [-half, half],
]

/** What a walker stands on over the middle of a slab of 6 by 6 m, and past it. */
function floors(slab: Partial<SlabNode>) {
  nodeRegistry._register(slabDefinition as never)
  const level = LevelNode.parse({ id: 'level_a', level: 0, children: ['slab_a'] })
  const pit = SlabNode.parse({ id: 'slab_a', parentId: level.id, polygon: square(3), ...slab })
  const nodes: AnyNode[] = [SiteNode.parse({ id: 'site_a' }), level, pit]
  useScene.setState({ nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) })
  for (const node of nodes) {
    const root = new Group()
    if (node === pit) root.add(buildSlabGeometry(pit))
    root.updateMatrixWorld(true)
    sceneRegistry.nodes.set(node.id, root)
    sceneRegistry.byType[node.type]!.add(node.id)
  }
  const world = buildFirstPersonColliderWorldFromRegistry()!
  const heights = [0, 8].map((x) => {
    const ray = new Raycaster(new Vector3(x, 20, 0.1), new Vector3(0, -1, 0))
    return ray.intersectObject(world.mesh as Mesh, false)[0]?.point.y
  })
  world.dispose()
  return heights
}

test('a recessed slab is a pit that is walked in, and the ground is closed past it', () => {
  const [inside, outside] = floors({ elevation: -1.2, recessed: true })
  expect(inside).toBeCloseTo(-1.2, 2)
  expect(outside).toBeCloseTo(0, 4)
})

test('the ground stays closed over one with holes and over a slab that is not recessed', () => {
  for (const slab of [
    { elevation: -1.2, recessed: true, holes: [square(2.9)] },
    { elevation: -1.2, recessed: false },
  ])
    expect(floors(slab)[0]).toBeCloseTo(0, 4)
})
