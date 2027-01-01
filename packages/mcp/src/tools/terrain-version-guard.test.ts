import { beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { createTerrainField, encodeTerrainField } from '@pascal-app/core'
import {
  type AnyNode,
  type AnyNodeId,
  LevelNode,
  RampNode,
  SiteNode,
  SlabNode,
  TerrainTileNode,
} from '@pascal-app/core/schema'
import { SceneBridge } from '../bridge/scene-bridge'
import { createSceneOperations } from '../operations'
import { registerApplyPatch } from './apply-patch'
import { registerSharedTools } from './shared-tools'

describe('apply_patch terrain-version guard', () => {
  let client: Client
  let bridge: SceneBridge
  let siteV1Id: string
  let buildingV1Id: string
  let levelV1Id: string

  const callPatch = async (patches: Record<string, unknown>[]) => {
    const result = await client.callTool({ name: 'apply_patch', arguments: { patches } })
    return {
      isError: Boolean(result.isError),
      body: JSON.parse((result.content as { text: string }[])[0]!.text),
    }
  }

  const setupMixedScene = () => {
    const baseNodes = { ...bridge.getNodes() }
    const v2Site = SiteNode.parse({
      id: 'site_v2',
      name: 'V2 Site',
      terrainVersion: 2,
      children: ['level_v2'],
    })
    const v2Level = LevelNode.parse({
      id: 'level_v2',
      name: 'V2 Level',
      parentId: 'site_v2',
      children: ['slab_v2_draped'],
    })
    const v2Slab = SlabNode.parse({
      id: 'slab_v2_draped',
      parentId: 'level_v2',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      terrainMode: 'draped',
    })
    bridge.setScene(
      {
        ...baseNodes,
        site_v2: v2Site,
        level_v2: v2Level,
        slab_v2_draped: v2Slab,
      } as Record<string, AnyNode>,
      [siteV1Id, 'site_v2'],
    )
    bridge.flushDirty()
  }

  beforeEach(async () => {
    bridge = new SceneBridge()
    bridge.setScene({}, [])
    bridge.loadDefault()
    const nodes = Object.values(bridge.getNodes())
    siteV1Id = nodes.find((node) => node.type === 'site')!.id
    buildingV1Id = nodes.find((node) => node.type === 'building')!.id
    levelV1Id = nodes.find((node) => node.type === 'level')!.id
    bridge.flushDirty()

    const server = new McpServer({ name: 'test', version: '0.0.0' })
    registerApplyPatch(server, bridge)
    registerSharedTools(server, createSceneOperations({ bridge }))
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'test-client', version: '0.0.0' })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  })

  test('P1-1: respects patch.parentId precedence when creating v2 nodes targeting v1 in a mixed scene', async () => {
    setupMixedScene()
    const ramp = RampNode.parse({
      id: 'ramp_patch_parent',
      start: [0, 0],
      segments: [{ type: 'line', end: [6, 0] }],
      width: 3,
      startHeight: 0,
      endHeight: 1,
    })
    const res = await callPatch([{ op: 'create', parentId: siteV1Id, node: ramp }])
    expect(res.isError).toBe(true)
    expect(res.body.code).toBe('requires_terrain_v2')
    expect(bridge.getNodes().ramp_patch_parent).toBeUndefined()
    expect(bridge.flushDirty()).toEqual([])

    // Same ramp targeting site_v2 succeeds.
    const ok = await callPatch([{ op: 'create', parentId: 'site_v2', node: ramp }])
    expect(ok.isError).toBe(false)
    expect(bridge.getNodes().ramp_patch_parent).toBeDefined()
  })

  test('P1-2: blocks multi-op create flat slab + update to draped on v1 and move-flat + restore draped', async () => {
    const flatSlab = SlabNode.parse({
      id: 'slab_two_step',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      terrainMode: 'flat',
    })
    const res = await callPatch([
      { op: 'create', parentId: levelV1Id, node: flatSlab },
      { op: 'update', id: 'slab_two_step', data: { terrainMode: 'draped' } },
    ])
    expect(res.isError).toBe(true)
    expect(res.body.code).toBe('requires_terrain_v2')
    expect(bridge.getNodes().slab_two_step).toBeUndefined()
    expect(bridge.flushDirty()).toEqual([])

    setupMixedScene()
    const moved = await callPatch([
      { op: 'update', id: 'slab_v2_draped', data: { parentId: levelV1Id, terrainMode: 'flat' } },
      { op: 'update', id: 'slab_v2_draped', data: { terrainMode: 'draped' } },
    ])
    expect(moved.isError).toBe(true)
    expect(moved.body.code).toBe('requires_terrain_v2')
    expect(bridge.getNodes().slab_v2_draped?.parentId).toBe('level_v2')
    expect(bridge.flushDirty()).toEqual([])
  })

  test('P1-3: blocks reparenting a v2 container carrying draped descendants into a v1 building', async () => {
    setupMixedScene()
    const res = await callPatch([
      { op: 'update', id: 'level_v2', data: { parentId: buildingV1Id } },
    ])
    expect(res.isError).toBe(true)
    expect(res.body.code).toBe('requires_terrain_v2')
    expect(bridge.getNodes().level_v2?.parentId).toBe('site_v2')
    expect(bridge.flushDirty()).toEqual([])
  })

  test('P1-4: blocks delete+recreate of a v2 container under v1 retaining draped descendants', async () => {
    setupMixedScene()
    const recreated = LevelNode.parse({
      id: 'level_v2',
      name: 'Recreated Under V1',
      children: ['slab_v2_draped'],
    })
    const res = await callPatch([
      { op: 'delete', id: 'level_v2' },
      { op: 'create', parentId: buildingV1Id, node: recreated },
    ])
    expect(res.isError).toBe(true)
    expect(res.body.code).toBe('requires_terrain_v2')
    expect(bridge.getNodes().level_v2?.parentId).toBe('site_v2')
    expect(bridge.flushDirty()).toEqual([])
  })

  test('P1-5: blocks downgrading a v2 site to terrainVersion 1 while creating or keeping v2 nodes under it', async () => {
    setupMixedScene()
    const ramp = RampNode.parse({
      id: 'ramp_after_downgrade',
      start: [0, 0],
      segments: [{ type: 'line', end: [6, 0] }],
      width: 3,
      startHeight: 0,
      endHeight: 1,
    })
    const res = await callPatch([
      { op: 'update', id: 'site_v2', data: { terrainVersion: 1 } },
      { op: 'create', parentId: 'site_v2', node: ramp },
    ])
    expect(res.isError).toBe(true)
    expect(res.body.code).toBe('requires_terrain_v2')
    expect(bridge.getNodes().ramp_after_downgrade).toBeUndefined()
    expect((bridge.getNodes().site_v2 as SiteNode | undefined)?.terrainVersion).toBe(2)
    expect(bridge.flushDirty()).toEqual([])
  })

  test('P1-6: blocks delete+recreate of site_v2 without terrainVersion retaining draped slab or creating ramp', async () => {
    setupMixedScene()
    const recreatedWithChild = SiteNode.parse({
      id: 'site_v2',
      name: 'Recreated Without Version',
      children: ['level_v2'],
    })
    const res1 = await callPatch([
      { op: 'delete', id: 'site_v2' },
      { op: 'create', node: recreatedWithChild },
    ])
    expect(res1.isError).toBe(true)
    expect(res1.body.code).toBe('requires_terrain_v2')
    expect((bridge.getNodes().site_v2 as SiteNode | undefined)?.terrainVersion).toBe(2)
    expect(bridge.flushDirty()).toEqual([])

    const recreatedEmpty = SiteNode.parse({
      id: 'site_v2',
      name: 'Recreated Empty Without Version',
      children: [],
    })
    const ramp = RampNode.parse({
      id: 'ramp_on_recreated_site',
      start: [0, 0],
      segments: [{ type: 'line', end: [6, 0] }],
      width: 3,
      startHeight: 0,
      endHeight: 1,
    })
    const res2 = await callPatch([
      { op: 'delete', id: 'site_v2' },
      { op: 'create', node: recreatedEmpty },
      { op: 'create', parentId: 'site_v2', node: ramp },
    ])
    expect(res2.isError).toBe(true)
    expect(res2.body.code).toBe('requires_terrain_v2')
    expect(bridge.getNodes().ramp_on_recreated_site).toBeUndefined()
    expect((bridge.getNodes().site_v2 as SiteNode | undefined)?.terrainVersion).toBe(2)
    expect(bridge.flushDirty()).toEqual([])
  })

  const setupTiledScene = () => {
    const tile = TerrainTileNode.parse({
      id: 'terrain-tile_last',
      parentId: 'site_tiled',
      ix: 0,
      iz: 0,
      heights: encodeTerrainField(createTerrainField({ cols: 65, rows: 65 })).heights,
    })
    const ramp = RampNode.parse({
      id: 'ramp_kept',
      parentId: 'site_tiled',
      start: [0, 0],
      segments: [{ type: 'line', end: [6, 0] }],
      endHeight: 1,
    })
    const site = SiteNode.parse({
      id: 'site_tiled',
      terrainVersion: 2,
      children: [tile.id, ramp.id],
    })
    bridge.setScene({ [site.id]: site, [tile.id]: tile, [ramp.id]: ramp }, [site.id])
    bridge.clearHistory()
    bridge.flushDirty()
  }
  const clearVersion = { op: 'update', id: 'site_tiled', data: { terrainVersion: null } }
  const deleteTile = { op: 'delete', id: 'terrain-tile_last' }

  for (const [order, patches] of [
    ['clear the version, then delete the last tile', [clearVersion, deleteTile]],
    ['delete the last tile, then clear the version', [deleteTile, clearVersion]],
  ] as const)
    test(`a ramp never outlives its site's second terrain model: ${order}`, async () => {
      setupTiledScene()
      const before = JSON.stringify(bridge.exportJSON())
      const res = await callPatch([...patches])
      expect(res.isError).toBe(true)
      expect(res.body.code).toBe('requires_terrain_v2')
      expect(JSON.stringify(bridge.exportJSON())).toBe(before)
      expect(bridge.getHistory().pastCount).toBe(0)
      expect(bridge.flushDirty()).toEqual([])
    })

  for (const [what, after] of [
    ['deleted again', [{ op: 'delete', id: 'ramp_transient' }]],
    [
      'edited, then deleted again',
      [
        { op: 'update', id: 'ramp_transient', data: { endHeight: -2 } },
        { op: 'delete', id: 'ramp_transient' },
      ],
    ],
    ['moved to a v2 site', [{ op: 'update', id: 'ramp_transient', data: { parentId: 'site_v2' } }]],
  ] as [string, Record<string, unknown>[]][])
    for (const terrainMode of ['cut-fill', 'none'])
      test(`blocks a ramp (${terrainMode}) created on v1 and ${what} in the same patch`, async () => {
        setupMixedScene()
        bridge.clearHistory()
        const before = JSON.stringify(bridge.exportJSON())
        const create = {
          op: 'create',
          parentId: siteV1Id,
          node: {
            id: 'ramp_transient',
            type: 'ramp',
            start: [0, 0],
            segments: [{ type: 'line', end: [6, 0] }],
            endHeight: -1,
            terrainMode,
          },
        }
        // Twice: a tile left by the first would have brought the site to v2 for the second.
        for (const patches of [[create, ...after], [create]]) {
          const res = await callPatch(patches)
          expect(res.isError).toBe(true)
          expect(res.body).toMatchObject({
            code: 'requires_terrain_v2',
            patchIndex: 0,
            id: 'ramp_transient',
          })
          expect(JSON.stringify(bridge.exportJSON())).toBe(before)
          expect(bridge.getHistory()).toEqual({ pastCount: 0, futureCount: 0 })
          expect(bridge.flushDirty()).toEqual([])
        }
        expect(Object.values(bridge.getNodes()).some(({ type }) => type === 'terrain-tile')).toBe(
          false,
        )
      })

  test('duplicate_node copies a draped slab only onto a level of a v2 site', async () => {
    setupMixedScene()
    const levelV2b = LevelNode.parse({ id: 'level_v2b', parentId: 'site_v2', children: [] })
    bridge.createNode(levelV2b, 'site_v2' as AnyNodeId)
    bridge.clearHistory()
    bridge.flushDirty()
    const before = JSON.stringify(bridge.exportJSON())
    const duplicate = (targetLevelId: string) =>
      client.callTool({
        name: 'duplicate_node',
        arguments: { ids: ['slab_v2_draped'], targetLevelId },
      })

    const refused = await duplicate(levelV1Id)
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused.content)).toContain('requires_terrain_v2')
    expect(JSON.stringify(bridge.exportJSON())).toBe(before)
    expect(bridge.getHistory().pastCount).toBe(0)
    expect(bridge.flushDirty()).toEqual([])

    expect((await duplicate(levelV2b.id)).isError).toBeFalsy()
    expect(
      Object.values(bridge.getNodes()).filter(
        (node) => node.type === 'slab' && node.parentId === levelV2b.id,
      ),
    ).toMatchObject([{ terrainMode: 'draped' }])
  })
})
