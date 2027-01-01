import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  applyHeightPatch,
  BuildingNode,
  boxCrossesTerrainBreak,
  createTerrainField,
  encodeTerrainField,
  flattenPatch,
  heightAt,
  LevelNode,
  nodeRegistry,
  planRampCreation,
  RampNode,
  rampHeightAt,
  rampOutline,
  rampProjectPoint,
  SiteNode,
  SlabNode,
  sceneRegistry,
  TerrainBreakNode,
  terrainFieldOf,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  BoxGeometry,
  type BufferGeometry,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Vector3,
} from 'three'
import {
  CENTRE,
  floorUnder,
  mount,
  register,
  releaseWorlds,
  setNodes,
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

describe('an island behind a seawall, on tiled ground', () => {
  const SEA = -6
  // Off the sample grid, so the wall runs through the middle of cells.
  const WALL = 20.3

  beforeEach(() => {
    register('terrain-break', 'site', TerrainBreakNode, { siteGround: 'sheet' })
  })

  function island() {
    const seawall = TerrainBreakNode.parse({
      id: 'terrain-break_wall',
      parentId: 'site_a',
      kind: 'retaining',
      line: [...square(WALL), [-WALL, -WALL]],
      left: 0,
      right: SEA,
      batterDeg: 15,
    })
    const site = SiteNode.parse({
      id: 'site_a',
      children: [seawall.id],
      polygon: { type: 'polygon', points: square(100) },
    })
    setNodes(site, seawall)
    mount(site)
    return { field: terrainFieldOf(site, useScene.getState().nodes)!, seawall }
  }

  test('the ground holds level up to the wall and drops there, as it is drawn', () => {
    const { field } = island()
    const world = streamed(0, 1.65, 18)
    for (let z = 14; z <= 26; z += 0.05) {
      if (Math.abs(z - WALL) < 0.13) continue
      const authored = heightAt(field, 0.1, z)
      expect(authored).toBeCloseTo(z < WALL ? 0 : SEA, 6)
      expect(floorUnder(world, 0.1, z), `z ${z.toFixed(2)}`).toBeCloseTo(authored, 3)
    }
  })

  test('the wall face stops a walker at its foot', () => {
    const { seawall } = island()
    mount(seawall, mesh('', new PlaneGeometry(40, 6), 0, -3, WALL))
    const end = walk(streamed(0, SEA + 1, 23), [0, 23], [0, 18], SEA)
    expect(end.z).toBeGreaterThan(WALL + 0.2)
  })

  test('the parts of a crossed tile cover it once and stay small enough for no worker', () => {
    const { field } = island()
    let crossed = 0
    let covered = 0
    for (const tile of terrainColliderTiles(field)) {
      const { min, max } = tile.bounds
      covered += (max.x - min.x) * (max.z - min.z)
      expect(tile.broken).toBe(
        field.terrainBreaks!.some((b) => boxCrossesTerrainBreak(b, min.x, min.z, max.x, max.z)),
      )
      if (!tile.broken) continue
      crossed++
      const geometry = createTileColliderGeometry(field, tile)
      expect(geometry.getAttribute('position').count).toBeLessThanOrEqual(6144)
    }
    expect(crossed).toBeGreaterThan(0)
    const across = (field.cols - 1) * field.spacing + 2000
    expect(covered).toBeCloseTo(across * across, 3)
  })
})

describe('a ramp over the ground', () => {
  test.each(worlds)('its deck carries the walker up (%s)', (_, world) => {
    register('ramp', 'site', RampNode, { siteGround: 'solid' })
    const ramp = RampNode.parse({
      id: 'ramp_a',
      parentId: 'site_a',
      start: [0, 0],
      segments: [{ type: 'line', end: [0, 10] }],
      endHeight: 1,
      terrainMode: 'none',
    })
    const site = SiteNode.parse({ id: 'site_a', children: [ramp.id] })
    setNodes(site, ramp)
    mount(site)
    const deck = new BoxGeometry(3, 0.15, Math.hypot(10, 1))
      .translate(0, -0.075, 0)
      .rotateX(-Math.atan2(1, 10))
    mount(ramp, mesh('ramp', deck, 0, 0.5, 5))
    expect(floorUnder(world(), 0, 5)).toBeCloseTo(0.5, 3)
    // The half metre of float is spent by z = 5; from there the capsule rests on the deck.
    const end = walk(world(), [0, -1], [0, 8])
    expect(end.y).toBeCloseTo(end.z / 10 + CENTRE - 0.5, 1)
    expect(floorUnder(world(), 0, 8)).toBeCloseTo(0.8, 3)
  })
})

describe('a ramp dug into the ground', () => {
  const LENGTH = 10
  type Layout = { yawDeg?: number; width?: number; endHeight?: number; level?: boolean }

  /** A ramp from the origin of a flat lot that it is graded into, and a place along and across it. */
  function dig({ yawDeg = 0, width = 3, endHeight = -1, level = false }: Layout) {
    register('ramp', 'site', RampNode, {
      siteGround: 'solid',
      groundOpenings: (node) => {
        const ramp = node as RampNode
        const floor = (x: number, z: number) =>
          rampHeightAt(ramp, rampProjectPoint(ramp, [x, z]).distance)
        return [{ outline: rampOutline(ramp), floor }]
      },
    })
    const yaw = (yawDeg * Math.PI) / 180
    const at = (along: number, across = 0): [number, number] => [
      Math.cos(yaw) * along - Math.sin(yaw) * across,
      Math.sin(yaw) * along + Math.cos(yaw) * across,
    ]
    const storey = LevelNode.parse({ id: 'level_g', parentId: 'site_a', level: 0 })
    const site = SiteNode.parse({
      id: 'site_a',
      terrainVersion: 2,
      children: level ? [storey.id] : [],
      polygon: { type: 'polygon', points: square(25) },
    })
    useScene
      .getState()
      .setScene({ [site.id]: site, ...(level ? { [storey.id]: storey } : {}) }, [site.id])
    const ramp = RampNode.parse({
      id: 'ramp_a',
      parentId: site.id,
      start: at(0),
      segments: [{ type: 'line', end: at(LENGTH) }],
      width,
      endHeight,
    })
    const { create = [], update = [] } = planRampCreation(ramp, useScene.getState().nodes)
    useScene.getState().applyNodeChanges({ create, update } as never)
    const deck = new BoxGeometry(Math.hypot(LENGTH, endHeight), 0.15, width)
      .translate(0, -0.075, 0)
      .rotateZ(Math.atan2(endHeight, LENGTH))
      .translate(LENGTH / 2, endHeight / 2, 0)
      .rotateY(-yaw)
    for (const node of Object.values(useScene.getState().nodes) as AnyNode[])
      mount(node, ...(node.id === ramp.id ? [mesh('ramp', deck, 0, 0, 0)] : []))
    return { at, deckAt: (along: number) => (endHeight * along) / LENGTH }
  }

  const layouts = worlds.flatMap(([name]) =>
    [0, 33].flatMap((yawDeg) =>
      [3, 1.2].flatMap((width) =>
        [false, true].map((level) => [name, yawDeg, width, level] as const),
      ),
    ),
  )
  const around = (name: string, x: number, z: number) =>
    name === 'streamed' ? streamed(x, 1, z) : worlds[1][1]()

  test.each(layouts)(
    'carries a walker down to its end (%s, %p°, %p m wide, a storey: %p)',
    (...of) => {
      const [name, yawDeg, width, level] = of
      const { at, deckAt } = dig({ yawDeg, width, level })
      const end = walk(around(name, ...at(LENGTH / 2)), at(1), at(LENGTH - 1))
      const along = Math.hypot(end.x, end.z)
      expect(along).toBeGreaterThan(LENGTH - 1.3)
      expect(end.y).toBeLessThan(CENTRE + 0.05)
      expect(end.y).toBeGreaterThan(deckAt(along) + CENTRE - 0.55)
    },
  )

  // Deep enough that a walker would pass under the cut edge of the ground beside the deck.
  test.each(worlds)('its sides hold a walker in a deep cut (%s)', (name) => {
    const { at, deckAt } = dig({ endHeight: -3, level: true })
    const world = around(name, ...at(8))
    for (const across of [4, -4]) {
      const end = walk(world, at(9), at(9, across), deckAt(9))
      expect(Math.abs(end.z)).toBeLessThan(1.5 - 0.2)
    }
  })

  // And on a fill: under the deck the ground is open, and its side is closed down to the ground.
  test.each(worlds)('nobody walks into a fill from beside it (%s)', (name) => {
    const { at } = dig({ endHeight: 3 })
    const end = walk(around(name, ...at(8)), at(9, 5), at(9, 0))
    expect(end.z).toBeGreaterThan(1.5)
  })
})

describe('a kind that is dug into the ground and has water in it', () => {
  const HALF = 3
  const DEPTH = 1.35

  function basin(options: { base?: number; sculpted?: boolean } = {}) {
    const { base = 0, sculpted = false } = options
    register('acme:basin', 'furnish', undefined, {
      excludedColliderMeshes: (name) => name.startsWith('surface-of-'),
      groundOpenings: (node, { bottomOf }) => {
        const floor = bottomOf(node.id)
        return floor === null ? [] : [{ outline: square(HALF), floor }]
      },
    })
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
    const node = { id: 'basin_a', type: 'acme:basin', visible: true, parentId: level.id } as never
    setNodes(site, level, node)
    mount(site)
    const wall = (x: number, z: number, along: boolean) =>
      mesh(
        'walls',
        new BoxGeometry(along ? 2 * HALF + 0.4 : 0.2, DEPTH, along ? 0.2 : 2 * HALF),
        x,
        base - DEPTH / 2,
        z,
      )
    const surface = (name: string, y: number) =>
      mesh(name, new PlaneGeometry(2 * HALF, 2 * HALF).rotateX(-Math.PI / 2), 0, y, 0)
    mount(
      node,
      surface('floor', base - DEPTH),
      wall(0, HALF + 0.1, true),
      wall(0, -HALF - 0.1, true),
      wall(HALF + 0.1, 0, false),
      wall(-HALF - 0.1, 0, false),
      surface('surface-of-water', base - 0.1),
    )
  }

  for (const [name, build] of worlds) {
    test(`${name}: a walker stands on the basin floor, not on the water or the ground over it`, () => {
      basin()
      const world = build()
      expect(floorUnder(world, 0, 0)).toBeCloseTo(-DEPTH, 4)
      expect(floorUnder(world, 2.5, -2.5)).toBeCloseTo(-DEPTH, 4)
      expect(floorUnder(world, HALF + 1, 0)).toBeCloseTo(0, 4)
    })

    test(`${name}: the same basin dug into sculpted ground is open`, () => {
      basin({ sculpted: true })
      const world = build()
      expect(floorUnder(world, 0.3, 0.4)).toBeCloseTo(-DEPTH, 4)
      expect(floorUnder(world, HALF + 1, 0)).toBeCloseTo(0, 4)
    })
  }

  test('the basin walls hold a walker in from the floor', () => {
    basin()
    const end = walk(streamed(0, 0, 0), [0, 0], [6, 0], -DEPTH)
    expect(end.x).toBeCloseTo(HALF - 0.25, 1)
  })

  test('an opening with no floor in it never drops a walker through the ground', () => {
    basin()
    sceneRegistry.nodes.delete('basin_a')
    expect(floorUnder(streamed(0, 1, 0), 0.3, 0.4)).toBeCloseTo(0, 4)
  })

  test('only its own meshes are left out: one of the same name is solid in another kind', () => {
    register('acme:table', 'furnish', undefined)
    const table = { id: 'table_a', type: 'acme:table', visible: true, parentId: null } as never
    const site = SiteNode.parse({ id: 'site_a' })
    setNodes(site, table)
    mount(site)
    mount(table, mesh('surface-of-table', new BoxGeometry(2, 0.1, 2), 0, 0.75, 0))
    for (const [, build] of worlds) expect(floorUnder(build(), 0, 0)).toBeCloseTo(0.8, 4)
  })

  test('ground far under one on a podium stays closed', () => {
    basin({ base: 6 })
    const world = streamed(0, 5, 0)
    expect(floorUnder(world, 0, 0, 3)).toBeCloseTo(0, 4)
  })
})

describe('a storey at grade with no slab, over ground that is dug into', () => {
  /** A 2 m wide trench from x = 0 to x = 8, its floor falling 1 m, by a wall of the storey or none. */
  function trench({ wall, sculpted }: { wall: boolean; sculpted: boolean }) {
    const floorAt = (x: number) => -x / 8
    register('wall', 'structure', WallNode)
    register('acme:trench', 'furnish', undefined, {
      groundOpenings: () => [
        {
          outline: [
            [0, -1],
            [8, -1],
            [8, 1],
            [0, 1],
          ],
          floor: floorAt,
        },
      ],
    })
    const field = createTerrainField({ cols: 41, rows: 41, spacing: 1, origin: [-20, -20] })
    const low = { minX: -20, minZ: 10, maxX: 20, maxZ: 20 }
    const dug = applyHeightPatch(field, flattenPatch(field, low, -2)!)
    const site = SiteNode.parse({
      id: 'site_a',
      children: ['building_a'],
      ...(sculpted ? { terrain: encodeTerrainField(dug) } : {}),
    })
    const building = BuildingNode.parse({
      id: 'building_a',
      parentId: site.id,
      children: ['level_g'],
    })
    const walls = wall
      ? [WallNode.parse({ id: 'wall_a', parentId: 'level_g', start: [3, -4], end: [3, 4] })]
      : []
    const level = LevelNode.parse({
      id: 'level_g',
      parentId: building.id,
      level: 0,
      children: walls.map(({ id }) => id),
    })
    const node = { id: 'trench_a', type: 'acme:trench', visible: true, parentId: site.id } as never
    setNodes(site, building, level, ...walls, node)
    for (const plain of [site, building, level]) mount(plain)
    const bed = new PlaneGeometry(Math.hypot(8, 1), 2).rotateX(-Math.PI / 2)
    mount(node, mesh('bed', bed.rotateZ(-Math.atan2(1, 8)), 4, -0.5, 0))
  }

  const scenes = worlds.flatMap(([name, world]) =>
    [false, true].flatMap((wall) =>
      [false, true].map((sculpted) => [name, wall, sculpted, world] as const),
    ),
  )
  test.each(scenes)('its stand-in floor is open there (%s, a wall: %p, sculpted: %p)', (...of) => {
    const [, wall, sculpted, build] = of
    trench({ wall, sculpted })
    const world = build()
    for (const x of [1, 4, 7]) expect(floorUnder(world, x, 0.8)).toBeCloseTo(-x / 8, 4)
    expect(floorUnder(world, 4, 1.2)).toBeCloseTo(0, 4)
    // Ground sculpted below the storey is what is walked on past its walls.
    expect(floorUnder(world, 5, 13)).toBeCloseTo(sculpted ? -2 : 0, 4)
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
