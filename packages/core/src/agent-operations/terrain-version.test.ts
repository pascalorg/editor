import { describe, expect, test } from 'bun:test'
import { AgentRefusal } from '../agent-tools/refusal'
import { normalizeScene } from '../ingress/normalize-scene'
import { groundHeightAt } from '../lib/site-ground-height'
import { resolveSiteTerrainVersion } from '../lib/terrain-version'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, SiteNode } from '../schema'
import { cloneSceneGraph } from '../utils/clone-scene-graph'
import { GROUNDS, runTool, slopedLot } from './__fixtures__/sloped-lots'
import { TERRAIN_V2_TOOLS, terrainWriteRefusal } from './terrain-version-guard'

type Nodes = Record<string, AnyNode>

const siteOf = (nodes: Nodes) => queryNodes<SiteNode>(nodes, { type: 'site' })[0]!
const versioned = (nodes: Nodes, terrainVersion: unknown): Nodes => {
  const { terrainVersion: _dropped, ...site } = siteOf(nodes)
  return {
    ...nodes,
    [site.id]: {
      ...site,
      ...(terrainVersion === undefined ? {} : { terrainVersion }),
    } as unknown as AnyNode,
  }
}
const heights = (nodes: Nodes) => {
  const site = siteOf(nodes)
  const read: number[] = []
  for (let x = -18; x <= 18; x += 1.7)
    for (let z = -23; z <= 23; z += 1.9) read.push(groundHeightAt(site, x, z, nodes))
  return read
}

/** A lot with everything Terrain v2 stores: tiles, a wall holding a drop, a ramp and a draped path. */
function tiledScene(): Nodes {
  const calls: [string, Record<string, unknown>][] = [
    [
      'carve_terrain_pad',
      {
        pad: [
          [8, -14],
          [13, -14],
          [13, -8],
          [8, -8],
        ],
        padHeightM: 1,
        blendM: 1,
      },
    ],
    [
      'add_terrain_break',
      {
        line: [
          [-14, -18],
          [-9, -18],
          [-9, -13],
          [-14, -13],
          [-14, -18],
        ],
        kind: 'retaining',
        left: 4.5,
        right: 'ground',
      },
    ],
    [
      'add_ramp',
      { start: [10, 18], segments: [{ type: 'line', end: [10, 8] }], width: 3, endHeight: -1 },
    ],
    [
      'add_site_surface',
      {
        kind: 'path',
        polygon: [
          [-12, 8],
          [-10, 8],
          [-10, 16],
          [-12, 16],
        ],
        terrainMode: 'draped',
      },
    ],
  ]
  return calls.reduce<Nodes>(
    (nodes, [tool, input]) => runTool(nodes, tool, input).nodes,
    slopedLot({ ground: GROUNDS.steep }),
  )
}

const load = (nodes: Nodes): Nodes =>
  normalizeScene({ nodes, rootNodeIds: [siteOf(nodes).id] } as Parameters<typeof normalizeScene>[0])
    .scene.nodes as Nodes

const refusalOf = (run: () => unknown): AgentRefusal => {
  try {
    run()
  } catch (error) {
    if (error instanceof AgentRefusal) return error
    throw error
  }
  throw new Error('Expected a refusal')
}

describe('which terrain a scene is on', () => {
  const sculpted = slopedLot({ ground: GROUNDS.steep })

  test('a sculpted lot with no version, or version 1, is on the first', () => {
    for (const version of [undefined, 1]) {
      const nodes = versioned(sculpted, version)
      expect(resolveSiteTerrainVersion(nodes)).toBe(1)
      expect(resolveSiteTerrainVersion(siteOf(nodes), nodes)).toBe(1)
    }
  })

  test('tiles or a break under a site put it on the second, whatever the site says', () => {
    const tiled = tiledScene()
    for (const kept of ['terrain-tile', 'terrain-break'])
      for (const version of [undefined, null, 1]) {
        const other = kept === 'terrain-tile' ? 'terrain-break' : 'terrain-tile'
        const nodes = Object.fromEntries(
          Object.entries(versioned(tiled, version)).filter(([, node]) => node.type !== other),
        )
        expect(resolveSiteTerrainVersion(nodes)).toBe(2)
        expect(resolveSiteTerrainVersion(siteOf(nodes), nodes)).toBe(2)
      }
  })
})

describe('loading a stored scene', () => {
  test('a version 1 lot loads with nothing written on it and the same ground', () => {
    const stored = versioned(slopedLot({ ground: GROUNDS.steep }), undefined)
    const loaded = load(stored)
    expect('terrainVersion' in siteOf(loaded)).toBe(false)
    expect(siteOf(loaded).terrain).toEqual(siteOf(stored).terrain)
    expect(heights(loaded)).toEqual(heights(stored))
  })

  test('an empty version on a lot with no tiles is dropped', () => {
    const loaded = load(versioned(slopedLot({ ground: GROUNDS.steep }), null))
    expect('terrainVersion' in siteOf(loaded)).toBe(false)
    expect(resolveSiteTerrainVersion(loaded)).toBe(1)
  })

  test('a tiled lot stored without its version is named and reads the same ground', () => {
    const tiled = tiledScene()
    for (const version of [undefined, null]) {
      const loaded = load(versioned(tiled, version))
      expect(siteOf(loaded).terrainVersion).toBe(2)
      expect(heights(loaded)).toEqual(heights(tiled))
      for (const type of ['terrain-tile', 'terrain-break', 'ramp'] as const)
        expect(queryNodes(loaded, { type })).toEqual(queryNodes(tiled, { type }))
    }
  })

  test('a ramp stored with bare target ids keeps them as references', () => {
    const tiled = tiledScene()
    const [ramp] = queryNodes(tiled, { type: 'ramp' }) as (AnyNode & Record<string, any>)[]
    const { site, ...effect } = ramp!.terrainEffect
    const stored = {
      ...tiled,
      [ramp!.id]: {
        ...ramp!,
        endTargetId: 'door_front',
        terrainEffect: { siteId: site.target, ...effect },
      } as unknown as AnyNode,
    }
    expect(load(stored)[ramp!.id]).toEqual({
      ...ramp!,
      endTarget: { target: 'door_front' },
    } as never)
  })
})

describe('copying a tiled scene', () => {
  test('keeps its version, tiles, breaks, ramps, draped surfaces and ground', () => {
    const nodes = tiledScene()
    const copy = cloneSceneGraph({ nodes, rootNodeIds: [siteOf(nodes).id] } as never).nodes as Nodes
    const site = siteOf(copy)
    expect(site.id).not.toBe(siteOf(nodes).id)
    expect(site.terrainVersion).toBe(2)
    const bare = (type: 'terrain-tile' | 'terrain-break' | 'ramp', of: Nodes) =>
      queryNodes(of, { type }).map((node) => {
        const {
          id: _id,
          parentId: _parentId,
          terrainEffect,
          ...rest
        } = node as never as Record<string, any>
        const { site: receiptOf, ...effect } = terrainEffect ?? {}
        if (receiptOf) expect(receiptOf.target).toBe(siteOf(of).id)
        return { ...rest, effect }
      })
    for (const type of ['terrain-tile', 'terrain-break', 'ramp'] as const) {
      expect(bare(type, nodes).length).toBeGreaterThan(0)
      expect(bare(type, copy)).toEqual(bare(type, nodes))
      for (const node of queryNodes(copy, { type })) expect(node.parentId).toBe(site.id)
    }
    const draped = (of: Nodes) =>
      queryNodes(of, { type: 'slab' }).filter((slab) => (slab as any).terrainMode === 'draped')
        .length
    expect(draped(copy)).toBe(1)
    expect(heights(copy)).toEqual(heights(nodes))
  })
})

describe('tools on a version 1 lot', () => {
  const nodes = versioned(slopedLot({ ground: GROUNDS.steep }), undefined)
  const inputs: Record<(typeof TERRAIN_V2_TOOLS)[number], Record<string, unknown>> = {
    add_ramp: { start: [10, 18], segments: [{ type: 'line', end: [10, 8] }], endHeight: 0 },
    add_terrain_break: {
      line: [
        [-15, 0],
        [15, 0],
      ],
      kind: 'cliff',
      left: 2,
      right: 0,
    },
    shape_site_terrain: {
      operation: 'raise',
      area: { kind: 'circle', x: 0, z: 10, radiusM: 3 },
      heightM: 1,
    },
    carve_terrain_pad: {
      pad: [
        [8, 8],
        [12, 8],
        [12, 12],
      ],
      padHeightM: 0,
    },
    grade_around_house: {},
    seat_house: {},
    set_terrain_plane: {},
    grade_along_line: {},
    add_terraces: {},
  }

  for (const tool of TERRAIN_V2_TOOLS)
    test(`${tool} is refused and says why`, () => {
      const before = JSON.stringify(nodes)
      const refusal = refusalOf(() => runTool(nodes, tool, inputs[tool]))
      expect(refusal.code).toBe('requires_terrain_v2')
      expect(refusal.message).toStartWith('Requires Terrain v2')
      expect(JSON.stringify(nodes)).toBe(before)
    })

  test('a draped path is refused, a flat one is laid', () => {
    const path = {
      kind: 'path',
      polygon: [
        [-12, 8],
        [-10, 8],
        [-10, 16],
        [-12, 16],
      ],
    }
    expect(
      refusalOf(() => runTool(nodes, 'add_site_surface', { ...path, terrainMode: 'draped' })).code,
    ).toBe('requires_terrain_v2')
    const laid = runTool(nodes, 'add_site_surface', path).nodes
    expect(resolveSiteTerrainVersion(laid)).toBe(1)
  })

  test('no raw write brings tiles, breaks, ramps or the version in', () => {
    const site = siteOf(nodes)
    for (const type of ['terrain-tile', 'terrain-break', 'ramp'])
      expect(
        terrainWriteRefusal(nodes, [
          { op: 'create', node: { id: `${type}_x`, type, parentId: site.id } as never },
        ])?.code,
      ).toBe('requires_terrain_v2')
    expect(
      terrainWriteRefusal(nodes, [
        { op: 'update', id: site.id, data: { terrainVersion: 2 } as never },
      ])?.code,
    ).toBe('requires_terrain_v2')
    expect(
      terrainWriteRefusal(nodes, [{ op: 'update', id: site.id, data: { name: 'Lot' } as never }]),
    ).toBeNull()
  })

  for (const [tool, input] of [
    ['read_site_terrain', {}],
    ['sample_terrain_line', { from: [-10, -10], to: [10, 10], stepM: 1 }],
    ['read_terrain_contours', { intervalM: 1 }],
    ['read_terrain_facts', {}],
    ['describe_terrain_under_house', {}],
  ] as const)
    test(`${tool} reads the version 1 ground and writes nothing`, () => {
      const answered = runTool(nodes, tool, input)
      expect(answered.nodes).toEqual(nodes)
    })

  test('a second version 2 site does not unlock version 2 writes on a version 1 site', () => {
    const v1Site = siteOf(nodes)
    const v2SiteId = 'site_v2_sibling'
    const v2RampId = 'ramp_on_v2'
    const v2LevelId = 'level_on_v2'
    const v2SlabId = 'slab_draped_on_v2'
    const v1Building = queryNodes(nodes, { type: 'building' })[0]!
    const v1Level = queryNodes(nodes, { type: 'level' })[0]!
    const mixed: Nodes = {
      ...nodes,
      [v2SiteId]: {
        ...v1Site,
        id: v2SiteId,
        name: 'V2 Site',
        terrainVersion: 2,
        children: [v2RampId, v2LevelId],
      },
      [v2RampId]: {
        id: v2RampId,
        type: 'ramp',
        parentId: v2SiteId,
        name: 'V2 Ramp',
      } as never,
      [v2LevelId]: {
        id: v2LevelId,
        type: 'level',
        parentId: v2SiteId,
        name: 'V2 Level',
        children: [v2SlabId],
      } as never,
      [v2SlabId]: {
        id: v2SlabId,
        type: 'slab',
        parentId: v2LevelId,
        terrainMode: 'draped',
      } as never,
    }
    // Writing v2 nodes or fields onto the v1 site is still refused.
    for (const type of ['terrain-tile', 'terrain-break', 'ramp'])
      expect(
        terrainWriteRefusal(mixed, [
          { op: 'create', node: { id: `${type}_bad`, type, parentId: v1Site.id } as never },
        ])?.code,
      ).toBe('requires_terrain_v2')
    expect(
      terrainWriteRefusal(mixed, [
        { op: 'update', id: v1Site.id, data: { terrainVersion: 2 } as never },
      ])?.code,
    ).toBe('requires_terrain_v2')
    expect(
      terrainWriteRefusal(mixed, [
        { op: 'update', id: v1Site.id, data: { terrainZones: [] } as never },
      ])?.code,
    ).toBe('requires_terrain_v2')
    // Reparenting a v2 ramp from the v2 site into the v1 site is refused.
    expect(
      terrainWriteRefusal(mixed, [
        { op: 'update', id: v2RampId, data: { parentId: v1Site.id } as never },
      ])?.code,
    ).toBe('requires_terrain_v2')
    // Reparenting a container carrying a draped slab into a v1 building is refused.
    expect(
      terrainWriteRefusal(mixed, [
        { op: 'update', id: v2LevelId, data: { parentId: v1Building.id } as never },
      ])?.code,
    ).toBe('requires_terrain_v2')
    // Multi-op create flat slab + update to draped under v1 is refused.
    expect(
      terrainWriteRefusal(nodes, [
        {
          op: 'create',
          node: {
            id: 'slab_seq',
            type: 'slab',
            parentId: v1Level.id,
            terrainMode: 'flat',
          } as never,
        },
        { op: 'update', id: 'slab_seq', data: { terrainMode: 'draped' } as never },
      ])?.code,
    ).toBe('requires_terrain_v2')
    // Multi-op move slab onto v1 as flat + restore draped is refused.
    expect(
      terrainWriteRefusal(mixed, [
        {
          op: 'update',
          id: v2SlabId,
          data: { parentId: v1Level.id, terrainMode: 'flat' } as never,
        },
        { op: 'update', id: v2SlabId, data: { terrainMode: 'draped' } as never },
      ])?.code,
    ).toBe('requires_terrain_v2')
    // Creating a v2 node on the v2 site itself remains allowed.
    expect(
      terrainWriteRefusal(mixed, [
        { op: 'create', node: { id: 'ramp_ok', type: 'ramp', parentId: v2SiteId } as never },
      ]),
    ).toBeNull()
  })

  test('a site keeps its second model as long as what only it holds', () => {
    const site = siteOf(nodes)
    const tile = { id: 'terrain-tile_last', type: 'terrain-tile', parentId: site.id } as never
    const ramp = { id: 'ramp_kept', type: 'ramp', parentId: site.id } as never
    // No stated version: the tile alone puts the site on the second model.
    const tiled: Nodes = { ...nodes, 'terrain-tile_last': tile, ramp_kept: ramp }
    const deleteTile = { op: 'delete', id: 'terrain-tile_last' } as const
    expect(terrainWriteRefusal(tiled, [deleteTile])).toMatchObject({
      code: 'requires_terrain_v2',
      details: { id: 'ramp_kept', index: 0 },
    })
    expect(
      terrainWriteRefusal(tiled, [
        { op: 'update', id: 'terrain-tile_last', data: { parentId: 'site_other' } as never },
      ])?.code,
    ).toBe('requires_terrain_v2')

    const stated: Nodes = { ...tiled, [site.id]: { ...site, terrainVersion: 2 } }
    const clear = { op: 'update', id: site.id, data: { terrainVersion: undefined } } as never
    expect(terrainWriteRefusal(stated, [deleteTile])).toBeNull()
    expect(terrainWriteRefusal(stated, [clear])).toBeNull()
    for (const writes of [
      [clear, deleteTile],
      [deleteTile, clear],
    ])
      expect(terrainWriteRefusal(stated, writes)?.code).toBe('requires_terrain_v2')
    // With the ramp gone too, nothing is left that the first model cannot hold.
    expect(
      terrainWriteRefusal(stated, [clear, deleteTile, { op: 'delete', id: 'ramp_kept' }]),
    ).toBeNull()
  })
})
