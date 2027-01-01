import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { createTerrainField, encodeTerrainField } from '@pascal-app/core'
import { TERRAIN_V2_TOOLS } from '@pascal-app/core/agent-operations'
import { SiteNode } from '@pascal-app/core/schema'
import { SceneBridge } from '../bridge/scene-bridge'
import { createPascalMcpServer } from '../server'

const field = createTerrainField({ cols: 65, rows: 65, spacing: 0.5, origin: [-16, -16] })
for (let i = 0; i < field.heights.length; i++) field.heights[i] = (i % 65) * 5
const line = [
  [-4, 0],
  [4, 0],
]
const square = [
  [-3, -3],
  [3, -3],
  [3, 3],
  [-3, 3],
]
const AUTHORING: Record<(typeof TERRAIN_V2_TOOLS)[number], Record<string, unknown>> = {
  add_ramp: {
    start: [-4, 0],
    segments: [{ type: 'line', end: [4, 0] }],
    width: 3,
    startHeight: 0,
    endHeight: 1,
  },
  add_terrain_break: { line, kind: 'cliff', left: 2, right: 0 },
  shape_site_terrain: { verb: 'raise', area: square, amountM: 1 },
  carve_terrain_pad: { pad: square, targetM: 0 },
  grade_around_house: { polygon: square, fallM: 0.15, overM: 3 },
  seat_house: { strategy: 'balance' },
  set_terrain_plane: {
    area: square,
    through: [{ at: [0, 0], heightM: 0 }],
    slopePercent: 2,
    directionDeg: 0,
  },
  grade_along_line: { line, startM: 0, endM: 1, widthM: 2 },
  add_terraces: { line, widthM: 2, count: 2, riseM: 0.5 },
}

let bridge: SceneBridge
let client: Client
let server: ReturnType<typeof createPascalMcpServer>

beforeEach(async () => {
  const site = SiteNode.parse({ id: 'site_v1', terrain: encodeTerrainField(field) })
  bridge = new SceneBridge()
  bridge.setScene({ [site.id]: site }, [site.id])
  bridge.clearHistory()
  server = createPascalMcpServer({ bridge })
  client = new Client({ name: 'terrain-v1', version: '0.0.0' })
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
})
afterEach(async () => {
  await client.close()
  await server.close()
})

const call = async (name: string, input: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: input })
  return {
    refused: Boolean(result.isError),
    text: (result.content as { text: string }[])[0]!.text,
    data: result.structuredContent as Record<string, unknown> | undefined,
  }
}

describe('a Terrain v1 site over MCP', () => {
  test.each(TERRAIN_V2_TOOLS.map((name) => [name] as const))(
    '%s asks for Terrain v2 and writes nothing',
    async (name) => {
      const before = structuredClone(bridge.getNodes())
      const { refused, text } = await call(name, AUTHORING[name])
      expect(refused).toBe(true)
      expect(text).toContain('requires_terrain_v2')
      expect(text).toContain('Requires Terrain v2')
      expect(bridge.getNodes()).toEqual(before)
      expect(bridge.undo()).toBe(0)
    },
  )

  test('apply_patch brings in no tile, break, ramp, draped slab or version', async () => {
    const before = structuredClone(bridge.getNodes())
    const create = (node: Record<string, unknown>) => ({
      op: 'create',
      parentId: 'site_v1',
      node: { object: 'node', parentId: 'site_v1', ...node },
    })
    const patches = [
      create({
        id: 'terrain-tile_a',
        type: 'terrain-tile',
        ix: 0,
        iz: 0,
        heights: encodeTerrainField(createTerrainField()).heights,
      }),
      create({
        id: 'terrain-break_a',
        type: 'terrain-break',
        line,
        kind: 'cliff',
        left: 2,
        right: 0,
      }),
      create({
        id: 'ramp_a',
        type: 'ramp',
        start: [0, 0],
        segments: [{ type: 'line', end: [4, 0] }],
        endHeight: 1,
      }),
      create({ id: 'slab_a', type: 'slab', polygon: square, terrainMode: 'draped' }),
      { op: 'update', id: 'site_v1', data: { terrainVersion: 2 } },
    ]
    for (const patch of patches) {
      const { refused, text } = await call('apply_patch', {
        patches: [{ op: 'update', id: 'site_v1', data: { name: 'Lot' } }, patch],
      })
      expect(refused).toBe(true)
      expect(JSON.parse(text)).toMatchObject({ code: 'requires_terrain_v2', patchIndex: 1 })
    }
    expect(bridge.getNodes()).toEqual(before)
    expect((await call('apply_patch', { patches: [patches[4]] })).refused).toBe(true)
  })

  test('its ground is read by every terrain read, at the heights it stores', async () => {
    const profile = await call('sample_terrain_line', { from: [-8, 0], to: [8, 0], stepM: 4 })
    expect((profile.data!.points as { yM: number }[]).map(({ yM }) => yM)).toEqual([
      0.8, 1.2, 1.6, 2, 2.4,
    ])
    for (const name of ['read_site_terrain', 'read_terrain_contours', 'read_terrain_facts'])
      expect({ name, refused: (await call(name, {})).refused }).toEqual({ name, refused: false })
  })
})
