import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import {
  createTerrainField,
  decodeTerrainField,
  encodeTerrainField,
  heightAt,
  persistedTerrainFieldOf,
} from '@pascal-app/core'
import {
  type AnyNode,
  type RampNode,
  SiteNode,
  type TerrainTileNode,
} from '@pascal-app/core/schema'
import { SceneBridge } from '../bridge/scene-bridge'
import { createSceneOperations } from '../operations'
import { registerApplyPatch } from './apply-patch'
import { registerSharedTools } from './shared-tools'

const SITE = 'site_r'
let bridge: SceneBridge
let client: Client
let server: McpServer
let rampId: string

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as { text: string }[])[0]?.text ?? ''
  if (result.isError) throw new Error(text)
  return JSON.parse(text) as Record<string, unknown>
}
const patch = (...patches: Record<string, unknown>[]) => call('apply_patch', { patches })
const nodes = () => bridge.getNodes() as Record<string, AnyNode>
const groundAt = (x: number, z: number) =>
  heightAt(persistedTerrainFieldOf(nodes()[SITE] as SiteNode, nodes())!, x, z)
const tiles = () =>
  Object.values(nodes()).filter((node): node is TerrainTileNode => node.type === 'terrain-tile')
/** The tile over the whole ramp, with its samples shaped by `edit`. */
function tileHeights(edit: (height: number, col: number, row: number) => number) {
  const [tile] = tiles()
  if (!tile || tiles().length !== 1) throw new Error('Expected the ramp on one tile')
  const field = createTerrainField({ cols: 65, rows: 65, step: tile.step })
  const { heights } = decodeTerrainField({ ...encodeTerrainField(field), heights: tile.heights })!
  for (let i = 0; i < heights.length; i++)
    field.heights[i] = Math.round(
      edit(heights[i]! * tile.step, i % 65, Math.floor(i / 65)) / tile.step,
    )
  return { id: tile.id, heights: encodeTerrainField(field).heights }
}

/** A flat lot with a 10 m ramp falling 1 m: the cut under its 15 cm deck is −0.65 m midway. */
beforeEach(async () => {
  bridge = new SceneBridge()
  const site = SiteNode.parse({
    id: SITE,
    terrainVersion: 2,
    polygon: {
      type: 'polygon',
      points: [
        [0, 0],
        [30, 0],
        [30, 30],
        [0, 30],
      ],
    },
  })
  bridge.setScene({ [SITE]: site }, [SITE])
  server = new McpServer({ name: 'ramp-ground', version: '0.0.0' })
  registerApplyPatch(server, bridge)
  registerSharedTools(server, createSceneOperations({ bridge }))
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
  client = new Client({ name: 'ramp-ground-client', version: '0.0.0' })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  await call('add_ramp', {
    start: [10, 10],
    segments: [{ type: 'line', end: [20, 10] }],
    width: 3,
    startHeight: 0,
    endHeight: -1,
  })
  rampId = Object.values(nodes()).find((node) => node.type === 'ramp')!.id
  bridge.clearHistory()
  expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
})

afterEach(async () => {
  await client.close()
  await server.close()
})

describe('deleting a ramp', () => {
  for (const [name, remove] of [
    ['delete_node', () => call('delete_node', { id: rampId })],
    ['apply_patch', () => patch({ op: 'delete', id: rampId })],
    ['the store', async () => void bridge.deleteNode(rampId as never)],
  ] as const)
    test(`by ${name} gives the ground back in one undo step`, async () => {
      await remove()
      expect(nodes()[rampId]).toBeUndefined()
      expect(groundAt(15, 10)).toBe(0)
      expect(bridge.getHistory().pastCount).toBe(1)
      bridge.undo()
      expect(nodes()[rampId]).toBeDefined()
      expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
    })

  test('keeps the terrain the same patch writes after it, to the sample', async () => {
    // The tile as it is, cut and all, with a bump away from the ramp.
    const written = tileHeights((height, col, row) => (col === 50 && row === 50 ? 2 : height))
    await patch(
      { op: 'delete', id: rampId },
      { op: 'update', id: written.id, data: { heights: written.heights } },
    )
    expect(tiles()).toMatchObject([{ id: written.id, heights: written.heights }])
    expect(groundAt(25, 25)).toBe(2)
    expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
  })

  test('gives back what the same patch left of its cut before it', async () => {
    const written = tileHeights((height, col, row) => (col === 50 && row === 50 ? 2 : height))
    await patch(
      { op: 'update', id: written.id, data: { heights: written.heights } },
      { op: 'delete', id: rampId },
    )
    expect(groundAt(25, 25)).toBe(2)
    expect(groundAt(15, 10)).toBe(0)
  })
})

describe('editing a ramp by a plain write', () => {
  for (const [name, edit] of [
    ['update_node', () => call('update_node', { id: rampId, data: { endHeight: -2 } })],
    ['apply_patch', () => patch({ op: 'update', id: rampId, data: { endHeight: -2 } })],
  ] as const)
    test(`${name} regrades the ground in one undo step`, async () => {
      await edit()
      expect(nodes()[rampId]).toMatchObject({ endHeight: -2 })
      expect(groundAt(15, 10)).toBeCloseTo(-1.15, 2)
      expect(bridge.getHistory().pastCount).toBe(1)
      bridge.undo()
      expect(nodes()[rampId]).toMatchObject({ endHeight: -1 })
      expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
    })

  test('a narrower ramp gives back what it no longer covers, and its deletion the rest', async () => {
    await patch(
      { op: 'update', id: rampId, data: { width: 1 } },
      { op: 'update', id: rampId, data: { endHeight: -2 } },
    )
    expect(groundAt(15, 11)).toBe(0)
    expect(groundAt(15, 10)).toBeCloseTo(-1.15, 2)
    await patch({ op: 'update', id: rampId, data: { width: 2 } }, { op: 'delete', id: rampId })
    expect(groundAt(15, 10)).toBe(0)
  })

  test('a field the ground does not follow is written alone', async () => {
    const before = tiles()
    await call('update_node', { id: rampId, data: { name: 'Drive' } })
    expect((nodes()[rampId] as RampNode).name).toBe('Drive')
    expect(tiles()).toEqual(before)
  })
})
