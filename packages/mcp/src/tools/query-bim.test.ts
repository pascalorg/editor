import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { PipeSegmentNode } from '@pascal-app/core/schema'
import { SceneBridge } from '../bridge/scene-bridge'
import { registerApplyPatch } from './apply-patch'
import { registerSharedTools } from './shared-tools'

test('query_bim returns a selectable ID, live length and comment after MCP edit and reload', async () => {
  const bridge = new SceneBridge()
  bridge.setScene({}, [])
  bridge.loadDefault()
  const level = bridge.findNodes({ type: 'level' })[0]!
  const pipe = PipeSegmentNode.parse({
    path: [
      [0, 0, 0],
      [3, 0, 0],
      [3, 4, 0],
    ],
    distribution: { specification: 'Example', system: 'Main' },
  })
  bridge.createNode(pipe, level.id)
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  registerSharedTools(server, bridge)
  registerApplyPatch(server, bridge)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '0.0.0' })
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const query = async () => {
      const r = await client.callTool({
        name: 'query_bim',
        arguments: { run: 'pipe', ids: [pipe.id] },
      })
      expect(r.isError).toBeFalsy()
      return r.structuredContent ?? JSON.parse((r.content as { text: string }[])[0]!.text)
    }
    expect(await query()).toMatchObject({ count: 1, results: [{ id: pipe.id, lengthM: 7 }] })
    const response = await client.callTool({
      name: 'apply_patch',
      arguments: {
        patches: [
          {
            op: 'update',
            id: pipe.id,
            data: {
              distribution: { comment: 'Inspect' },
              path: [
                [0, 0, 0],
                [0, 4, 0],
              ],
            },
          },
        ],
      },
    })
    expect(response.isError).toBeFalsy()
    const saved = bridge.exportJSON()
    bridge.setScene(saved.nodes, saved.rootNodeIds)
    expect(await query()).toMatchObject({
      count: 1,
      results: [
        { id: pipe.id, lengthM: 4, system: 'Main', specification: 'Example', comment: 'Inspect' },
      ],
    })
  } finally {
    await client.close()
    await server.close()
  }
})
