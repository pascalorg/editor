import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  applyHeightPatch,
  createTerrainField,
  elementBaseKind,
  encodeTerrainField,
  flattenPatch,
  heightAt,
  LevelNode,
  nodeRegistry,
  registerNode,
  SiteNode,
  SlabNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import {
  BoxGeometry,
  type BufferGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Vector3,
} from 'three'
import type { ViewerContribution } from '../../../lib/viewer-contribution'
import {
  floorUnder,
  releaseWorlds,
  square,
  streamed,
  walk,
  worlds,
} from './__tests__/walk-world.fixture'
import { siteObstacles } from './site-obstacles'
import { createTileColliderGeometry, terrainColliderTiles } from './terrain-collider-tiles'

const restoreRegistry = nodeRegistry._snapshot()

afterEach(() => {
  releaseWorlds()
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
})

function register(
  kind: string,
  category: AnyNodeDefinition['category'],
  schema: unknown,
  viewer?: ViewerContribution,
) {
  const base = elementBaseKind(kind)
  registerNode({
    kind,
    schema,
    schemaVersion: base?.version ?? 1,
    elementBase: Boolean(base),
    category,
    capabilities: {},
    extensions: { 'pascal:viewer': viewer },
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

describe('a kind that tells what of it stops a walker', () => {
  const asked: unknown[] = []
  beforeEach(() => {
    asked.length = 0
    register('test:post', 'site', undefined, {
      walkObstacles: (node, { ground }) => {
        asked.push(node.id)
        const [x, z] = (node as unknown as { at: [number, number] }).at
        const y = ground.heightAt(x, z)
        const box = new BoxGeometry(0.4, 3, 0.4).toNonIndexed().translate(x, y + 1.5, z)
        box.deleteAttribute('uv')
        box.computeBoundingBox()
        return [
          {
            surface: false,
            bounds: box.boundingBox!.clone(),
            *extract() {
              yield true
              return box
            },
          },
        ]
      },
    })
    register('test:sign', 'site', undefined)
  })

  function stand(...children: object[]) {
    const site = SiteNode.parse({ id: 'site_a' })
    setNodes(site, ...(children as AnyNode[]))
    mount(site)
  }
  const post = { id: 'post_a', type: 'test:post', parentId: 'site_a', visible: true, at: [0, 0] }

  for (const [name, build] of worlds)
    test(`${name}: it stops the walker there, and nowhere else`, () => {
      stand(post)
      const world = build()
      expect(walk(world, [-4, 0], [4, 0]).x).toBeCloseTo(-0.45, 1)
      expect(walk(world, [-4, 1.2], [4, 1.2]).x).toBeCloseTo(4, 1)
    })

  test('only the kinds that tell are asked, and only what stands on that site', () => {
    stand(
      post,
      { ...post, id: 'post_b', parentId: 'site_b' },
      { ...post, id: 'sign_a', type: 'test:sign' },
    )
    const found = [...siteObstacles('site_a', useScene.getState().nodes)]
    expect(found.map(({ node }) => node.id)).toEqual(['post_a'] as never)
    expect(asked).toEqual(['post_a'])
  })
})
