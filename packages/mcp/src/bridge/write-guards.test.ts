import { beforeEach, describe, expect, test } from 'bun:test'
import {
  createTerrainField,
  encodeTerrainField,
  heightAt,
  persistedTerrainFieldOf,
} from '@pascal-app/core'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  RampNode,
  SiteNode,
  SlabNode,
  TerrainBreakNode,
  TerrainTileNode,
} from '@pascal-app/core/schema'
import { type Patch, SceneBridge } from './scene-bridge'

const V2 = 'site_v2' as AnyNodeId
const V1 = 'site_v1' as AnyNodeId
const RAMP = 'ramp_w' as AnyNodeId
const BUILDING = 'building_w' as AnyNodeId
const points: [number, number][] = [
  [0, 0],
  [30, 0],
  [30, 30],
  [0, 30],
]
const rampFields = {
  start: [10, 10] as [number, number],
  segments: [{ type: 'line' as const, end: [20, 10] as [number, number] }],
  endHeight: -1,
}

let bridge: SceneBridge
const nodes = () => bridge.getNodes() as Record<string, AnyNode>
const groundAt = (x: number, z: number, site: string = V2) => {
  const field = persistedTerrainFieldOf(nodes()[site] as SiteNode, nodes())
  return field ? heightAt(field, x, z) : 0
}
const data = (fields: Record<string, unknown>) => fields as Partial<AnyNode>

/** The sites given, by id, with the version each is stored at, and a building under the first. */
function setSites(...sites: [id: AnyNodeId, version?: 2][]) {
  bridge = new SceneBridge()
  const scene: Record<string, AnyNode> = {}
  for (const [id, terrainVersion] of sites)
    scene[id] = SiteNode.parse({
      id,
      ...(terrainVersion ? { terrainVersion } : {}),
      polygon: { type: 'polygon', points },
    })
  const first = sites[0]![0]
  scene[BUILDING] = BuildingNode.parse({ id: BUILDING, parentId: first })
  ;(scene[first] as SiteNode).children.push(BUILDING as never)
  bridge.setScene(
    scene,
    sites.map(([id]) => id),
  )
  bridge.clearHistory()
}

/** `run` is refused with `code` and leaves the scene, its history and its dirty marks as they were. */
function refused(code: string, run: () => unknown) {
  bridge.clearHistory()
  bridge.flushDirty()
  const before = JSON.stringify(bridge.exportJSON())
  let error: unknown
  try {
    run()
  } catch (thrown) {
    error = thrown
  }
  expect(error).toMatchObject({ code })
  expect(JSON.stringify(bridge.exportJSON())).toBe(before)
  expect(bridge.getHistory()).toEqual({ pastCount: 0, futureCount: 0 })
  expect(bridge.flushDirty()).toEqual([])
}

/** The same write by each public door of the bridge. */
const updates = (id: AnyNodeId, fields: Record<string, unknown>) =>
  [
    ['updateNode', () => bridge.updateNode(id, data(fields))],
    ['applyPatch', () => bridge.applyPatch([{ op: 'update', id, data: data(fields) }])],
  ] as const

beforeEach(() => setSites([V2, 2], [V1]))

describe('an update that leaves a ramp its schema cannot read', () => {
  beforeEach(() => {
    bridge.createNode(RampNode.parse({ id: RAMP, ...rampFields }), V2)
    expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
  })

  for (const [name, write] of updates(RAMP, { endHeight: -2, use: 'bad' }))
    test(`is refused by ${name}: the ground would not follow the new profile`, () => {
      refused('invalid_update', write)
      bridge.updateNode(RAMP, data({ use: 'vehicle' }))
      expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
      bridge.updateNode(RAMP, data({ endHeight: -2 }))
      expect(groundAt(15, 10)).toBeCloseTo(-1.15, 2)
    })

  test('is refused though a later operation of the patch would mend it', () => {
    refused('invalid_update', () =>
      bridge.applyPatch([
        { op: 'update', id: RAMP, data: data({ endHeight: -2, use: 'bad' }) },
        { op: 'update', id: RAMP, data: data({ use: 'vehicle' }) },
      ]),
    )
    refused('requires_terrain_v2', () =>
      bridge.applyPatch([
        { op: 'update', id: RAMP, data: data({ parentId: V1, use: 'bad' }) },
        { op: 'update', id: RAMP, data: data({ use: 'vehicle' }) },
      ]),
    )
    expect(nodes()[RAMP]?.parentId).toBe(V2)
  })

  test('is refused for a ramp the same patch makes', () => {
    refused('invalid_update', () =>
      bridge.applyPatch([
        { op: 'delete', id: RAMP },
        { op: 'create', node: RampNode.parse({ id: 'ramp_n', ...rampFields }), parentId: V2 },
        { op: 'update', id: 'ramp_n' as AnyNodeId, data: data({ endHeight: -2, width: 'wide' }) },
      ]),
    )
  })
})

describe('what a node is cannot be changed by an update', () => {
  const receipt = {
    site: { target: V2 },
    origin: [0, 0],
    spacing: 0.5,
    cols: 2,
    rows: 2,
    step: 0.01,
  }
  for (const [what, fields] of [
    ['a ramp', { type: 'ramp', ...rampFields }],
    [
      'a ramp with a receipt',
      { type: 'ramp', ...rampFields, terrainEffect: { ...receipt, samples: [] } },
    ],
    ['a terrain tile', { type: 'terrain-tile', ix: 0, iz: 0 }],
    ['nothing', { type: undefined }],
    ['another node', { id: 'building_other' }],
  ] as const)
    for (const [name, write] of updates(BUILDING, fields))
      test(`${name} turns no building into ${what}`, () => refused('identity_change', write))

  test('nor for a node the same patch makes', () => {
    const made = BuildingNode.parse({ id: 'building_n' })
    refused('identity_change', () =>
      bridge.applyPatch([
        { op: 'create', node: made, parentId: V2 },
        { op: 'update', id: made.id, data: data({ type: 'ramp', ...rampFields }) },
      ]),
    )
  })

  test('restating it is no change', () => {
    for (const [, write] of updates(BUILDING, { id: BUILDING, type: 'building', name: 'House' }))
      write()
    expect(nodes()[BUILDING]).toMatchObject({ type: 'building', name: 'House' })
  })
})

describe('the terrain version is kept by every write, graded or not', () => {
  const ungraded = { ...rampFields, terrainMode: 'none' as const }
  const field = createTerrainField({ cols: 65, rows: 65 })
  const tile = TerrainTileNode.parse({
    id: 'terrain-tile_w',
    ix: 0,
    iz: 0,
    heights: encodeTerrainField(field).heights,
  })
  const v2Nodes: [string, AnyNode][] = [
    ['a terrain tile', tile],
    [
      'a terrain break',
      TerrainBreakNode.parse({
        id: 'terrain-break_w',
        kind: 'cliff',
        line: [
          [4, -1],
          [4, 31],
        ],
        left: 2,
        right: 0,
      }),
    ],
    ['a ramp', RampNode.parse({ id: RAMP, ...rampFields })],
    ['an ungraded ramp', RampNode.parse({ id: RAMP, ...ungraded })],
  ]

  for (const [what, node] of v2Nodes) {
    const create: Patch = { op: 'create', node, parentId: V1 }
    for (const [name, write] of [
      ['createNode', () => bridge.createNode(node, V1)],
      [
        'createNode with the parent in the node',
        () => bridge.createNode({ ...node, parentId: V1 } as AnyNode),
      ],
      ['applyPatch', () => bridge.applyPatch([create])],
    ] as const)
      test(`${name} puts no ${what.replace(/^an? /, '')} on a v1 site (${what})`, () => {
        refused('requires_terrain_v2', write)
        setSites([V1])
        refused('requires_terrain_v2', write)
      })
  }

  test('a site is not moved off v2 under a ramp that graded nothing', () => {
    bridge.createNode(RampNode.parse({ id: RAMP, ...ungraded }), V2)
    for (const terrainVersion of [undefined, 1])
      for (const [, write] of updates(V2, { terrainVersion })) refused('requires_terrain_v2', write)
    expect(nodes()[V2]).toMatchObject({ terrainVersion: 2 })
  })

  test('nor onto it by a plain write', () => {
    for (const [, write] of updates(V1, { terrainVersion: 2 }))
      refused('requires_terrain_v2', write)
  })

  test('nor is a v2 node moved to a v1 site', () => {
    bridge.createNode(RampNode.parse({ id: RAMP, ...ungraded }), V2)
    bridge.createNode(tile, V2)
    for (const id of [RAMP, tile.id as AnyNodeId])
      for (const [, write] of updates(id, { parentId: V1 })) refused('requires_terrain_v2', write)
  })

  test('a v2 site takes them all, and lets them go', () => {
    bridge.createNode(tile, V2)
    bridge.createNode(RampNode.parse({ id: RAMP, ...rampFields }), V2)
    bridge.deleteNode(RAMP)
    bridge.deleteNode(tile.id as AnyNodeId)
    expect(nodes()[tile.id]).toBeUndefined()
  })

  describe('on its way through a patch too, though a later operation would mend it', () => {
    const back = (id: string, parentId: AnyNodeId): Patch => ({
      op: 'update',
      id: id as AnyNodeId,
      data: data({ parentId }),
    })

    test('a ramp that graded nothing takes nothing from a v1 site', () => {
      bridge.createNode(RampNode.parse({ id: RAMP, ...ungraded }), V2)
      refused('requires_terrain_v2', () =>
        bridge.applyPatch([
          { op: 'update', id: RAMP, data: data({ parentId: V1, endHeight: -2 }) },
          back(RAMP, V2),
        ]),
      )
      expect(nodes()[RAMP]).toMatchObject({ parentId: V2, endHeight: -1 })
    })

    for (const [what, node] of v2Nodes)
      test(`nor is ${what} moved to one and back, or made there and moved`, () => {
        const at = node.id as AnyNodeId
        refused('requires_terrain_v2', () =>
          bridge.applyPatch([{ op: 'create', node, parentId: V1 }, back(at, V2)]),
        )
        bridge.createNode(node, V2)
        refused('requires_terrain_v2', () => bridge.applyPatch([back(at, V1), back(at, V2)]))
        refused('requires_terrain_v2', () =>
          bridge.applyPatch([back(at, V1), { op: 'delete', id: at }]),
        )
      })

    test('nor is what hangs under a building that visits one', () => {
      const level = LevelNode.parse({ id: 'level_w' })
      bridge.createNode(level, BUILDING)
      const draped = SlabNode.parse({ id: 'slab_w', polygon: points, terrainMode: 'draped' })
      bridge.createNode(draped, level.id as AnyNodeId)
      refused('requires_terrain_v2', () =>
        bridge.applyPatch([back(BUILDING, V1), back(BUILDING, V2)]),
      )
    })

    test('nor does a site leave v2 and come back to it', () => {
      bridge.createNode(RampNode.parse({ id: RAMP, ...ungraded }), V2)
      for (const terrainVersion of [1, undefined])
        refused('requires_terrain_v2', () =>
          bridge.applyPatch([
            { op: 'update', id: V2, data: data({ terrainVersion }) },
            { op: 'update', id: RAMP, data: data({ endHeight: -2 }) },
            { op: 'update', id: V2, data: data({ terrainVersion: 2 }) },
          ]),
        )
    })

    test('the refusal names the operation that does it', () => {
      bridge.createNode(RampNode.parse({ id: RAMP, ...ungraded }), V2)
      try {
        bridge.applyPatch([
          { op: 'update', id: BUILDING, data: data({ name: 'House' }) },
          back(RAMP, V1),
          back(RAMP, V2),
        ])
        expect.unreachable()
      } catch (error) {
        expect(error).toMatchObject({ details: { patchIndex: 1, id: RAMP } })
      }
    })

    test('the one tile that makes a site v2 may be replaced', () => {
      // A site stored with no version is v2 by its tile alone.
      bridge = new SceneBridge()
      const site = SiteNode.parse({ id: V2, polygon: { type: 'polygon', points } })
      const ramp = { ...RampNode.parse({ id: RAMP, ...ungraded }), parentId: V2 } as AnyNode
      site.children = [tile.id, RAMP] as never
      bridge.setScene({ [V2]: site, [tile.id]: { ...tile, parentId: V2 }, [RAMP]: ramp }, [V2])
      bridge.applyPatch([
        { op: 'delete', id: tile.id as AnyNodeId },
        { op: 'update', id: RAMP, data: data({ name: 'Drive' }) },
        { op: 'create', node: { ...tile, id: 'terrain-tile_n' } as AnyNode, parentId: V2 },
      ])
      expect(nodes()[RAMP]).toMatchObject({ name: 'Drive', parentId: V2 })
    })
  })

  test('the refusal names the operation of the patch that is refused', () => {
    bridge.createNode(RampNode.parse({ id: RAMP, ...ungraded }), V2)
    try {
      bridge.applyPatch([
        { op: 'update', id: BUILDING, data: data({ name: 'House' }) },
        { op: 'update', id: V2, data: data({ terrainVersion: undefined }) },
      ])
      expect.unreachable()
    } catch (error) {
      expect(error).toMatchObject({ code: 'requires_terrain_v2', details: { patchIndex: 1 } })
    }
  })
})
