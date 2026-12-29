import { beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { type AnyNode, ItemNode, SceneMaterial } from '@pascal-app/core/schema'
import { SceneBridge } from '../bridge/scene-bridge'
import { registerApplyPatch } from './apply-patch'

// The guards of an edit that is likely a slip, as an MCP client meets them.

describe('apply_patch guards', () => {
  let client: Client
  let bridge: SceneBridge
  let levelId: string

  const load = (nodes: AnyNode[], materials: SceneMaterial[] = []) => {
    bridge.applyPatch([
      ...materials.map((material) => ({ op: 'upsert_material' as const, material })),
      ...nodes.map((node) => ({ op: 'create' as const, node, parentId: levelId as never })),
    ])
  }
  const patch = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'apply_patch', arguments: args })
    return {
      isError: Boolean(result.isError),
      body: JSON.parse((result.content as { text: string }[])[0]!.text),
    }
  }

  beforeEach(async () => {
    bridge = new SceneBridge()
    bridge.setScene({}, [])
    bridge.loadDefault()
    levelId = Object.values(bridge.getNodes()).find((node) => node.type === 'level')!.id
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    registerApplyPatch(server, bridge)
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'test-client', version: '0.0.0' })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  })

  test('a ceiling finish on a cushion is refused, then written once acknowledged', async () => {
    load(
      [
        ItemNode.parse({
          id: 'item_sofa',
          name: 'Sofa',
          asset: {
            id: 'sofa',
            name: 'Sofa',
            category: 'furniture',
            thumbnail: '',
            src: 'asset://sofa.glb',
            dimensions: [2, 1, 1],
          },
        }),
      ],
      [
        SceneMaterial.parse({
          id: 'mat_coffer',
          name: 'Ceiling coffer',
          material: { properties: { color: '#c0a060' } },
        }),
      ],
    )
    const patches = [
      { op: 'update', id: 'item_sofa', data: { slots: { seat_cushion: 'scene:mat_coffer' } } },
    ]
    const refused = await patch({ patches })
    expect(refused.isError).toBe(true)
    expect(refused.body).toMatchObject({ code: 'material_class_mismatch', id: 'item_sofa' })
    const written = await patch({ patches, acknowledge: ['material_class_mismatch'] })
    expect(written.isError).toBe(false)
    expect(bridge.getNode('item_sofa' as never)).toMatchObject({
      slots: { seat_cushion: 'scene:mat_coffer' },
    })
  })

  test('a created cushion is held to the same finishes as an updated one', async () => {
    load(
      [],
      [
        SceneMaterial.parse({
          id: 'mat_coffer',
          name: 'Ceiling coffer',
          material: { properties: { color: '#c0a060' } },
        }),
      ],
    )
    const node = ItemNode.parse({
      id: 'item_sofa',
      name: 'Sofa',
      asset: {
        id: 'sofa',
        name: 'Sofa',
        category: 'furniture',
        thumbnail: '',
        src: 'asset://sofa.glb',
        dimensions: [2, 1, 1],
      },
      slots: { seat_cushion: 'scene:mat_coffer' },
    })
    const patches = [{ op: 'create', node, parentId: levelId }]
    const refused = await patch({ patches })
    expect(refused.isError).toBe(true)
    expect(refused.body).toMatchObject({ code: 'material_class_mismatch', id: 'item_sofa' })
    expect(bridge.getNode('item_sofa' as never)).toBeNull()
    expect((await patch({ patches, acknowledge: ['material_class_mismatch'] })).isError).toBe(false)
    expect(bridge.getNode('item_sofa' as never)).toMatchObject({
      slots: { seat_cushion: 'scene:mat_coffer' },
    })
  })

  test('a patch that takes the lamps out is refused with what it loses', async () => {
    const lamp = (index: number) =>
      ItemNode.parse({
        id: `item_lamp${index}`,
        name: 'Lamp',
        asset: {
          id: 'lamp',
          name: 'Lamp',
          category: 'lighting',
          thumbnail: '',
          src: 'asset://lamp.glb',
          dimensions: [0.3, 0.5, 0.3],
          interactive: { controls: [], effects: [{ kind: 'light', intensityRange: [0, 1] }] },
        },
      })
    load(Array.from({ length: 8 }, (_, index) => lamp(index)))
    const patches = Array.from({ length: 7 }, (_, index) => ({
      op: 'delete',
      id: `item_lamp${index}`,
    }))
    const refused = await patch({ patches })
    expect(refused.body).toMatchObject({
      code: 'light_sources_cut',
      lost: { lights: { before: 8, after: 1 } },
    })
    expect(bridge.getNode('item_lamp0' as never)).not.toBeNull()
    expect((await patch({ patches, acknowledge: ['light_sources_cut'] })).isError).toBe(false)
  })
})
