import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  HedgeNode,
  isImmutableNodeRecord,
  nodeRegistry,
  PlantingNode,
  planPlanting,
  registerNode,
  resolvePlantingAccept,
  resolveSiteGround,
  SiteNode,
  SlabNode,
  sceneRegistry,
  TREE_FORMS,
  TreeNode,
  useScene,
} from '@pascal-app/core'
import { type BufferGeometry, Group, PerspectiveCamera, Vector3 } from 'three'
import {
  floorUnder,
  releaseWorlds,
  square,
  streamed,
  walk,
  worlds,
} from '../../../viewer/src/components/viewer/first-person/__tests__/walk-world.fixture'
import { deriveFirstPersonSpawn } from '../../../viewer/src/components/viewer/first-person/build-collider-world'
import {
  type SiteObstacle,
  siteObstacles,
} from '../../../viewer/src/components/viewer/first-person/site-obstacles'
import { renderPlugin } from '../render'

const restoreRegistry = nodeRegistry._snapshot()

afterEach(() => {
  releaseWorlds()
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
})

function setNodes(...nodes: AnyNode[]) {
  useScene.setState({ nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) } as never)
}

function mount(node: AnyNode) {
  const root = new Group()
  sceneRegistry.nodes.set(node.id, root)
  sceneRegistry.byType[node.type]?.add(node.id)
  return root
}

/** Six times the volume enclosed: positive when every face of a closed solid looks outward. */
function volume(geometry: BufferGeometry) {
  const position = geometry.getAttribute('position')
  const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()]
  let sum = 0
  for (let i = 0; i < position.count; i += 3) {
    a.fromBufferAttribute(position, i)
    b.fromBufferAttribute(position, i + 1)
    c.fromBufferAttribute(position, i + 2)
    sum += a.dot(b.cross(c))
  }
  return sum / 6
}

function shapeOf(obstacle: SiteObstacle) {
  const shape = obstacle.extract()
  let step = shape.next()
  while (!step.done) step = shape.next()
  return step.value
}

describe('what grows on the site', () => {
  beforeEach(() => {
    for (const definition of renderPlugin.nodes!)
      if (['tree', 'hedge', 'planting'].includes(definition.kind)) registerNode(definition)
  })

  const siteOf = (...children: AnyNode[]) =>
    SiteNode.parse({ id: 'site_a', children: children.map((child) => child.id) })

  function plant(...children: AnyNode[]) {
    const site = siteOf(...children)
    setNodes(site, ...children)
    return mount(site)
  }

  const tree = (over: object = {}) =>
    TreeNode.parse({ id: 'tree_a', parentId: 'site_a', position: [0, 0, 0], heightM: 9, ...over })
  const hedge = (over: object = {}) =>
    HedgeNode.parse({
      id: 'hedge_a',
      parentId: 'site_a',
      path: [
        [0, -5],
        [0, 5],
      ],
      ...over,
    })
  const shrub = { habit: 'mound', height: 1.2, spread: 1, spacing: 0.9, layer: 'mid' } as const
  const bed = (over: object = {}) =>
    PlantingNode.parse({
      id: 'planting_a',
      parentId: 'site_a',
      outline: square(3),
      plants: [shrub],
      ...over,
    })

  for (const [name, build] of worlds) {
    test(`${name}: a trunk, a hedge and a bed each stop the walker`, () => {
      plant(
        tree({ position: [0, 0, 8] }),
        hedge({ path: [[0, -5], [0, 1]] }), // biome-ignore format: a line
        bed({ outline: square(3).map(([x, z]) => [x, z - 10]) }),
      )
      const world = build()
      for (const z of [8, -2, -10]) {
        const end = walk(world, [-5, z], [5, z])
        expect(end.x, `z ${z}`).toBeLessThan(0)
      }
      expect(walk(world, [-5, 4.5], [5, 4.5]).x).toBeCloseTo(5, 1)
    })
  }

  for (const form of TREE_FORMS)
    test(`a ${form} blocks at its trunk only: the walker passes under the crown`, () => {
      plant(tree({ form }))
      const world = streamed(0, 1, 0)
      expect(walk(world, [-4, 0], [4, 0]).x).toBeLessThan(-0.3)
      expect(walk(world, [-4, 0], [4, 0]).x).toBeGreaterThan(-1.1)
      expect(walk(world, [-4, 1.2], [4, 1.2]).x).toBeCloseTo(4, 1)
    })

  test('a trunk drawn three times as thick stops the walker that much sooner', () => {
    const reached = (over: object) => {
      plant(tree(over))
      return walk(streamed(0, 1, 0), [-4, 0], [4, 0]).x
    }
    const natural = reached({})
    expect(natural - reached({ trunkThickness: 3 })).toBeCloseTo(2 * 0.225, 1)
  })

  test('a gap left in a hedge lets the walker through', () => {
    plant(hedge({ gaps: [{ at: 5, width: 1.4 }] }))
    const world = streamed(0, 1, 0)
    expect(walk(world, [-3, 0], [3, 0]).x).toBeCloseTo(3, 1)
    expect(walk(world, [-3, 3], [3, 3]).x).toBeLessThan(0)
  })

  test('a knee-high shrub stops the walker instead of lifting them; a carpet is walked over', () => {
    const low = { ...shrub, height: 0.45 }
    plant(bed({ plants: [low] }))
    expect(walk(streamed(0, 1, 0), [-5, 0], [5, 0]).x).toBeLessThan(0)

    plant(bed({ plants: [{ ...shrub, habit: 'carpet', height: 0.12 }] }))
    const world = streamed(0, 1, 0)
    expect(walk(world, [-5, 0], [5, 0], 0.15).x).toBeCloseTo(5, 1)
    // The mulch is raised over the ground and carries the walker.
    expect(floorUnder(world, 0.2, 0.1)).toBeGreaterThan(0.05)
  })

  test('plants stand where the renderer plans them, also beside paving', () => {
    const paving = SlabNode.parse({
      id: 'slab_path',
      parentId: 'site_a',
      polygon: [
        [-0.8, -9],
        [0.8, -9],
        [0.8, 9],
        [-0.8, 9],
      ],
      metadata: { flatwork: 'walk' },
    })
    const node = bed({ outline: square(5) })
    plant(node, paving)
    const { nodes } = useScene.getState()
    const ground = resolveSiteGround('site_a', nodes)
    const plan = planPlanting(node, ground, resolvePlantingAccept(node, nodes, ground))
    expect(plan.placements.length).toBeGreaterThan(5)
    const solid = [...siteObstacles('site_a', nodes)].find((entry) => !entry.surface)!
    const position = shapeOf(solid)!.getAttribute('position')
    // 6 sides of 2 triangles and two caps of 4, three corners each.
    expect(position.count).toBe(plan.placements.length * 20 * 3)
    plan.placements.forEach((placement, i) => {
      let [minX, maxX] = [Infinity, -Infinity]
      for (let v = i * 60; v < (i + 1) * 60; v++) {
        minX = Math.min(minX, position.getX(v))
        maxX = Math.max(maxX, position.getX(v))
      }
      expect((minX + maxX) / 2).toBeCloseTo(placement.x, 4)
    })
    // The path through the bed stays open.
    expect(walk(streamed(0, 1, 0), [0, -7], [0, 7], 0.05).z).toBeCloseTo(7, 1)
  })

  test('every solid is closed with its faces outward and lies inside its indexed bounds', () => {
    const ring = { path: square(6), closed: true, id: 'hedge_ring' }
    plant(tree(), hedge(), hedge(ring), hedge({ id: 'hedge_low', height: 0.45, clip: 0 }), bed())
    for (const obstacle of siteObstacles('site_a', useScene.getState().nodes)) {
      const geometry = shapeOf(obstacle)!
      if (!obstacle.surface) expect(volume(geometry), obstacle.node.id).toBeGreaterThan(0.05)
      geometry.computeBoundingBox()
      expect(obstacle.bounds.clone().expandByScalar(1e-3).containsBox(geometry.boundingBox!)).toBe(
        true,
      )
    }
  })

  test('hidden plants do not collide, and an edit moves the obstacle', () => {
    const root = plant(tree({ visible: false }))
    expect(walk(streamed(0, 1, 0), [-4, 0], [4, 0]).x).toBeCloseTo(4, 1)

    const moved = tree({ position: [0, 0, 3] })
    setNodes(siteOf(moved), moved)
    sceneRegistry.nodes.set('site_a', root)
    const world = streamed(0, 1, 0)
    expect(walk(world, [-4, 0], [4, 0]).x).toBeCloseTo(4, 1)
    expect(walk(world, [-4, 3], [4, 3]).x).toBeLessThan(0)
  })

  test('a rebuilt stream gets its own copy of a bed it does not plan again', () => {
    const node = bed()
    const site = siteOf(node)
    useScene.getState().setScene({ [site.id]: site, [node.id]: node }, [site.id])
    const { nodes } = useScene.getState()
    expect(isImmutableNodeRecord(nodes)).toBe(true)
    const [first, again] = [0, 1].map(() => shapeOf([...siteObstacles(site.id, nodes)][0]!)!)
    first!.translate(5, 0, 0)
    expect(again).not.toBe(first)
    const position = again!.getAttribute('position')
    first!.dispose()
    const third = shapeOf([...siteObstacles(site.id, nodes)][0]!)!.getAttribute('position')
    expect(Array.from(third.array)).toEqual(Array.from(position.array))
  })

  test('nobody spawns on top of a hedge', () => {
    plant(hedge())
    const camera = new PerspectiveCamera()
    camera.position.set(0, 10, 0)
    const spawn = deriveFirstPersonSpawn(camera, streamed(0, 1, 0))
    expect(spawn.position[1]).toBeCloseTo(1.65, 3)
  })
})
