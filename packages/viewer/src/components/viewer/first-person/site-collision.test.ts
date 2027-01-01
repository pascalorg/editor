import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  applyHeightPatch,
  createTerrainField,
  elementBaseKind,
  encodeTerrainField,
  flattenPatch,
  HedgeNode,
  heightAt,
  isImmutableNodeRecord,
  LevelNode,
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
// biome-ignore lint/style/noRestrictedImports: The kinds themselves tell what of them stops a walker.
import { renderPlugin } from '@pascal-app/nodes/render'
import {
  BoxGeometry,
  type BufferGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Raycaster,
  Vector3,
} from 'three'
import {
  buildFirstPersonColliderWorldFromRegistry,
  deriveFirstPersonSpawn,
  type WalkWorld,
} from './build-collider-world'
import { stepCapsuleWithBvhCollisions } from './bvh-capsule-collision'
import { type SiteObstacle, siteObstacles } from './site-obstacles'
import { createTileColliderGeometry, terrainColliderTiles } from './terrain-collider-tiles'
import { acquireWalkColliderCells } from './walk-collider-cells'

const DOWN = new Vector3(0, -1, 0)
/** The standing capsule's centre over the floor: 0.5 m of float, then half of 0.25 + 0.8 + 0.25. */
const CENTRE = 1.15
const restoreRegistry = nodeRegistry._snapshot()
const releases: Array<() => void> = []

afterEach(() => {
  for (const release of releases.splice(0)) release()
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
})

function register(kind: string, category: AnyNodeDefinition['category'], schema: unknown) {
  const base = elementBaseKind(kind)
  registerNode({
    kind,
    schema,
    schemaVersion: base?.version ?? 1,
    elementBase: Boolean(base),
    category,
    capabilities: {},
  } as never)
}

function setNodes(...nodes: AnyNode[]) {
  useScene.setState({ nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) } as never)
}

function mount(node: AnyNode, ...meshes: Mesh[]) {
  const root = new Group()
  if (meshes.length) root.add(...meshes)
  root.updateMatrixWorld(true)
  sceneRegistry.nodes.set(node.id, root)
  sceneRegistry.byType[node.type]?.add(node.id)
  return root
}

const mesh = (name: string, geometry: BufferGeometry, x: number, y: number, z: number) => {
  const part = new Mesh(geometry, new MeshBasicMaterial())
  part.name = name
  part.position.set(x, y, z)
  return part
}

/** The world the Walk controller installs around a point, through the cell stream. */
function streamed(x: number, y: number, z: number): WalkWorld {
  const lease = acquireWalkColliderCells(undefined)
  releases.push(() => lease.release())
  const at = new Vector3(x, y, z)
  let world = lease.stream.advance(at, false)
  while (lease.stream.pending) world = lease.stream.advance(at, false)
  if (!world) throw new Error('no collision world')
  return world
}

function merged(): WalkWorld {
  const world = buildFirstPersonColliderWorldFromRegistry()
  if (!world) throw new Error('no collision world')
  releases.push(world.dispose)
  return world
}

const worlds = [
  ['streamed', () => streamed(0, 1, 0)],
  ['merged', merged],
] as const

function floorUnder(world: WalkWorld, x: number, z: number, from = 50) {
  const ray = new Raycaster(new Vector3(x, from, z), DOWN)
  return ray.intersectObjects(world.meshes ?? [world.mesh], false)[0]?.point.y
}

/** Walks the standing capsule in a straight line at 3 m/s and returns where it ends. */
function walk(world: WalkWorld, from: [number, number], to: [number, number], floor = 0) {
  const position = new Vector3(from[0], floor + CENTRE, from[1])
  const path = new Vector3(to[0] - from[0], 0, to[1] - from[1])
  const frames = Math.ceil((path.length() / 3) * 60)
  const velocity = path.clone().normalize().multiplyScalar(3)
  for (let i = 0; i < frames; i++)
    stepCapsuleWithBvhCollisions({
      position,
      velocity,
      colliderMeshes: world.meshes ?? [world.mesh],
      capsuleRadius: 0.25,
      capsuleLength: 0.8,
      delta: 1 / 60,
    })
  return position
}

const square = (half: number): Array<[number, number]> => [
  [-half, -half],
  [half, -half],
  [half, half],
  [-half, half],
]

describe('an island over a sea bed, on the largest field a site holds', () => {
  const SEA = -6
  const SHORE = 20
  const REACH = 128

  function island(...extra: AnyNode[]) {
    const bed = createTerrainField({ cols: 257, rows: 257, spacing: 1, origin: [-REACH, -REACH] })
    const all = { minX: -REACH, minZ: -REACH, maxX: REACH, maxZ: REACH }
    const land = { minX: -SHORE, minZ: -SHORE, maxX: SHORE, maxZ: SHORE }
    const sunk = applyHeightPatch(bed, flattenPatch(bed, all, SEA)!)
    const field = applyHeightPatch(sunk, flattenPatch(sunk, land, 0)!)
    const site = SiteNode.parse({ id: 'site_a', terrain: encodeTerrainField(field) })
    setNodes(site, ...extra)
    mount(site)
    return field
  }

  test('the ground holds level up to the shore and falls there, as it is drawn', () => {
    const field = island()
    const world = streamed(0, 1.65, 18)
    for (let z = 14; z <= 26; z += 0.05) {
      const authored = heightAt(field, 0.1, z)
      if (z < SHORE) expect(authored).toBeCloseTo(0, 6)
      if (z > SHORE + 1) expect(authored).toBeCloseTo(SEA, 6)
      expect(floorUnder(world, 0.1, z), `z ${z.toFixed(2)}`).toBeCloseTo(authored, 3)
    }
  })

  test('the apron slab carries the walker to its edge, with no slope of ground through it', () => {
    register('slab', 'structure', SlabNode)
    const apron = SlabNode.parse({ id: 'slab_apron', polygon: square(18), elevation: 0.05 })
    island(apron)
    mount(apron, mesh('slab', new BoxGeometry(36, 0.12, 36), 0, 0.05 - 0.06, 0))
    const world = streamed(0, 1.65, 17)
    for (const z of [15, 17, 17.9]) expect(floorUnder(world, 0, z)).toBeCloseTo(0.05, 4)
    for (const z of [18.1, 19, 19.9]) expect(floorUnder(world, 0, z)).toBeCloseTo(0, 4)
  })

  test('tiles cover the field once and stay small enough to publish without a worker', () => {
    const field = island()
    const sizeAt = (x: number, z: number) => {
      const at = new Vector3(x, 0, z)
      const tile = [...terrainColliderTiles(field)].find(({ bounds }) => bounds.containsPoint(at))!
      return createTileColliderGeometry(field, tile).getAttribute('position').count
    }
    let cells = 0
    for (const { cols, rows, bounds } of terrainColliderTiles(field)) {
      const inside = (line: number[]) => line.filter((at) => Math.abs(at) <= REACH).length - 1
      cells += inside(cols.at) * inside(rows.at)
      expect(bounds.min.y).toBe(bounds.max.y)
    }
    expect(cells).toBe((field.cols - 1) * (field.rows - 1))
    const shore = sizeAt(0.5, SHORE + 0.5)
    expect(shore).toBeGreaterThan(6)
    expect(shore).toBeLessThanOrEqual(6144)
    // Level ground away from the shore is one quad, not two thousand triangles.
    expect(sizeAt(100.5, 100.5)).toBe(6)
  })
})

describe('a swimming pool', () => {
  const HALF = 3
  const DEPTH = 1.35

  function pool(options: { base?: number; sculpted?: boolean } = {}) {
    const { base = 0, sculpted = false } = options
    register('pool:pool', 'furnish', undefined)
    const site = SiteNode.parse({
      id: 'site_a',
      children: ['building_a'],
      ...(sculpted
        ? {
            terrain: encodeTerrainField(
              createTerrainField({ cols: 41, rows: 41, spacing: 1, origin: [-20, -20] }),
            ),
          }
        : {}),
    })
    const level = LevelNode.parse({ id: 'level_g', level: 0, baseElevation: base })
    const opening = SlabNode.parse({
      id: 'slab_opening',
      parentId: level.id,
      polygon: square(HALF),
      holes: [square(HALF + 0.1)],
      elevation: base - 0.02,
      recessed: true,
      recessedRimElevation: base,
      metadata: { poolGroundOpeningFor: 'pool_a' },
    })
    const node = { id: 'pool_a', type: 'pool:pool', visible: true, parentId: level.id } as never
    setNodes(site, level, opening, node)
    mount(site)
    const wall = (x: number, z: number, along: boolean) =>
      mesh(
        'pool-shell-walls',
        new BoxGeometry(along ? 2 * HALF + 0.4 : 0.2, DEPTH, along ? 0.2 : 2 * HALF),
        x,
        base - DEPTH / 2,
        z,
      )
    const surface = (name: string, y: number) =>
      mesh(name, new PlaneGeometry(2 * HALF, 2 * HALF).rotateX(-Math.PI / 2), 0, y, 0)
    mount(
      node,
      surface('pool-shell-floor', base - DEPTH),
      wall(0, HALF + 0.1, true),
      wall(0, -HALF - 0.1, true),
      wall(HALF + 0.1, 0, false),
      wall(-HALF - 0.1, 0, false),
      surface('pool-water', base - 0.1),
      surface('waterfall-receiving-water', base - 0.1),
      surface('waterfall-bubble-cloud-mist', base - 0.1),
    )
  }

  for (const [name, build] of worlds) {
    test(`${name}: a walker stands on the basin floor, not on the water or the ground over it`, () => {
      pool()
      const world = build()
      expect(floorUnder(world, 0, 0)).toBeCloseTo(-DEPTH, 4)
      expect(floorUnder(world, 2.5, -2.5)).toBeCloseTo(-DEPTH, 4)
      expect(floorUnder(world, HALF + 1, 0)).toBeCloseTo(0, 4)
    })

    test(`${name}: the same basin dug into sculpted ground is open`, () => {
      pool({ sculpted: true })
      const world = build()
      expect(floorUnder(world, 0.3, 0.4)).toBeCloseTo(-DEPTH, 4)
      expect(floorUnder(world, HALF + 1, 0)).toBeCloseTo(0, 4)
    })
  }

  test('the basin walls hold a walker in from the floor', () => {
    pool()
    const end = walk(streamed(0, 0, 0), [0, 0], [6, 0], -DEPTH)
    expect(end.x).toBeCloseTo(HALF - 0.25, 1)
  })

  test('an opening slab with no basin in it never drops a walker through the ground', () => {
    const site = SiteNode.parse({ id: 'site_a' })
    const level = LevelNode.parse({ id: 'level_g', level: 0 })
    const slab = { parentId: level.id, polygon: square(HALF), elevation: -0.02, recessed: true }
    const cleared = SlabNode.parse({ ...slab, id: 'slab_cleared', holes: [square(HALF + 0.1)] })
    const unmounted = SlabNode.parse({
      ...slab,
      id: 'slab_unmounted',
      metadata: { poolGroundOpeningFor: 'pool_gone' },
    })
    for (const opening of [cleared, unmounted]) {
      setNodes(site, level, opening)
      mount(site)
      expect(floorUnder(streamed(0, 1, 0), 0.3, 0.4), opening.id).toBeCloseTo(0, 4)
    }
  })

  test('ground far under a pool on a podium stays closed', () => {
    pool({ base: 6 })
    const world = streamed(0, 5, 0)
    expect(floorUnder(world, 0, 0, 3)).toBeCloseTo(0, 4)
  })
})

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
