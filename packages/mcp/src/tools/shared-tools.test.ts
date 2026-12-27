import { beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { scriptSource } from '@pascal-app/core'
import {
  type AgentOperations,
  type AssetCatalogSource,
  assetCatalogSource,
} from '@pascal-app/core/agent-operations'
import { type PluginAgentTools, refuse } from '@pascal-app/core/agent-tools'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import {
  type AnyNodeId,
  BuildingNode,
  type Collection,
  GeometryArtifactManifest,
  LevelNode,
} from '@pascal-app/core/schema'
import { createPascalMcpServer } from '@pascal-app/mcp/server'
import { z } from 'zod'
import {
  AGENT_TOOL_CASES,
  type AgentToolCase,
} from '../../../core/src/agent-operations/__fixtures__/cases'
import { CATALOG_BRIEF } from '../../../core/src/agent-operations/__fixtures__/design-brief-cases'
import { SceneBridge } from '../bridge/scene-bridge'
import { createSceneOperations } from '../operations'
import { registerAddColumn } from './add-column'
import { ADDITIVE_TOOL_ANNOTATIONS } from './annotations'
import { type AssetCatalog, builtInCatalog } from './asset-catalog'
import { type PlanReadingHosts, registerOperationTool, registerSharedTools } from './shared-tools'

// Layer 2 of 3: the MCP tools, through a real client, on every shared tool's edge cases.
type Result = {
  isError?: boolean
  content: Array<{ type: string; text: string }>
  structuredContent?: Record<string, unknown>
}

test('hosted file tools work through MCP without loading a scene and preserve access refusals', async () => {
  const calls: unknown[] = []
  const server = createPascalMcpServer({
    bridge: new SceneBridge(),
    files: async (request) => {
      calls.push(request)
      if (request.projectId === 'project_denied') refuse('file_access_denied', 'Project not found')
      return { file: { id: 'asset_report', name: request.input.name } }
    },
  })
  const client = new Client({ name: 'file-client', version: '0.0.0' })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  try {
    const saved = (await client.callTool({
      name: 'upload_project_file',
      arguments: {
        projectId: 'project_report',
        phase: 'text',
        name: 'Budget.csv',
        mimeType: 'text/csv',
        content: 'area,cost\n',
      },
    })) as Result
    expect(saved.isError).toBeFalsy()
    expect(JSON.parse(saved.content[0]!.text)).toMatchObject({
      file: { id: 'asset_report', name: 'Budget.csv' },
    })
    expect(calls[0]).toMatchObject({
      projectId: 'project_report',
      name: 'upload_project_file',
      input: { content: 'area,cost\n' },
    })
    const invalid = (await client.callTool({
      name: 'upload_project_file',
      arguments: { phase: 'complete', name: 'Budget.csv', mimeType: 'text/csv' },
    })) as Result
    expect(invalid.isError).toBe(true)
    expect(calls).toHaveLength(1)
    const denied = (await client.callTool({
      name: 'get_project_file',
      arguments: { projectId: 'project_denied', fileId: 'asset_report' },
    })) as Result
    expect(denied.isError).toBe(true)
    expect(JSON.parse(denied.content[0]!.text)).toMatchObject({ code: 'file_access_denied' })
  } finally {
    await client.close()
    await server.close()
  }
})

describe('shared tools over MCP', () => {
  let bridge: SceneBridge
  let client: Client
  // The floor the host's person views for the case at hand; none, as on the remote MCP.
  let viewed: string | null = null
  const hosts: PlanReadingHosts = {}

  /** A server on the host's library for the case at hand: its own, else the built-in list. */
  async function connect(catalog: AssetCatalog) {
    bridge = new SceneBridge()
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    registerAddColumn(server, createSceneOperations({ bridge, activeLevelId: () => viewed }))
    registerSharedTools(
      server,
      createSceneOperations({ bridge, activeLevelId: () => viewed }),
      catalog,
      hosts,
    )
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'test-client', version: '0.0.0' })
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    await client.listTools()
  }

  for (const c of AGENT_TOOL_CASES) {
    if (c.surfaces && !c.surfaces.includes('mcp')) continue
    // A library is a list held whole, or a source each call reads what it needs of.
    const own = c.context?.catalog
    for (const source of own ? [false, true] : [false])
      test(`${c.tool}: ${c.name}${source ? ' (catalog source)' : ''}`, async () => {
        await connect(own ? (source ? assetCatalogSource(own) : own) : builtInCatalog)
        await runCase(c)
      })
  }

  async function runCase(c: AgentToolCase) {
    const { nodes, rootNodeIds } = c.scene()
    bridge.setScene(nodes as never, rootNodeIds as never, { familyVersions: FAMILY_VERSIONS })
    const designBrief =
      c.context?.designBrief === undefined ? CATALOG_BRIEF : (c.context.designBrief ?? undefined)
    bridge.agentSession.replace({
      ...(c.context?.session?.() ?? { checkpoints: {}, made: [] }),
      ...(designBrief ? { designBrief } : {}),
    })
    // Catalog facts supplied by each shared case; nothing is fetched.
    hosts.assetViews = async () => c.context?.assetViews ?? {}
    viewed = c.context?.activeLevelId ?? null
    const result = (await client.callTool({ name: c.tool, arguments: c.input })) as Result
    const payload =
      result.structuredContent ?? (JSON.parse(result.content[0]!.text) as Record<string, unknown>)
    if ('refusal' in c.expect) {
      expect(result.isError).toBe(true)
      expect(payload.code).toBe(c.expect.refusal)
      for (const text of c.expect.mentions ?? []) expect(String(payload.error)).toContain(text)
      return
    }
    expect(result.isError).toBeFalsy()
    expect(c.expect.session?.(bridge.agentSession.read()) ?? []).toEqual([])
    expect(payload).toMatchObject(c.expect.result)
    for (const id of c.expect.present ?? []) expect(bridge.getNode(id as AnyNodeId)).toBeTruthy()
    for (const id of c.expect.absent ?? []) expect(bridge.getNode(id as AnyNodeId)).toBeFalsy()
    for (const [id, fields] of Object.entries(c.expect.after ?? {}))
      expect(bridge.getNode(id as AnyNodeId)).toMatchObject(fields)
    for (const [key, entries] of Object.entries(c.expect.contains ?? {}))
      for (const entry of entries)
        expect((payload as Record<string, unknown[]>)[key]).toContainEqual(
          expect.objectContaining(entry),
        )
    for (const [key, entries] of Object.entries(c.expect.lacks ?? {}))
      for (const entry of entries)
        expect((payload as Record<string, unknown[]>)[key]).not.toContainEqual(
          expect.objectContaining(entry),
        )
    for (const text of c.expect.mentions ?? []) expect(JSON.stringify(payload)).toContain(text)
    expect(c.expect.check?.(payload, bridge.getNodes()) ?? []).toEqual([])
  }
})

// The hosted MCP searched 23 built-in items, no light or plant,
// while the chat searched the app's library; the agent found no wall light and left them out.
describe("search_assets over MCP reads the host's catalog", () => {
  async function call(query: string, catalog?: AssetCatalog) {
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    registerSharedTools(server, new SceneBridge(), catalog)
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-client', version: '0.0.0' })
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    return (await client.callTool({
      name: 'search_assets',
      arguments: { queries: [{ query }] },
    })) as Result
  }

  async function search(query: string, catalog?: AssetCatalog) {
    const payload = JSON.parse((await call(query, catalog)).content[0]!.text)
    return payload.groups[0].results.map((item: { id: string }) => item.id) as string[]
  }

  test('the model reads ids, names and placement facts; the structured result keeps the rest', async () => {
    const lamps = Array.from({ length: 30 }, (_, index) => ({
      id: `lamp-${index}`,
      category: 'lighting',
      name: `Lamp ${index}`,
      thumbnail: '',
      src: `asset://lamp-${index}`,
      dimensions: [0.3, 0.5, 0.3] as [number, number, number],
      ...(index === 0 && { attachTo: 'wall' as const }),
    }))
    const result = await call('lamp', lamps)
    const text = JSON.parse(result.content[0]!.text)
    const structured = result.structuredContent as typeof text
    expect(text.groups[0]).toMatchObject({ total: 30, truncated: true })
    expect(text.groups[0].results).toHaveLength(24)
    expect(text.groups[0].results[0]).toEqual({
      id: 'lamp-0',
      name: 'Lamp 0',
      dimensions: [0.3, 0.5, 0.3],
      attachTo: 'wall',
    })
    expect(text.groups[0].results[1]).toEqual({
      id: 'lamp-1',
      name: 'Lamp 1',
      dimensions: [0.3, 0.5, 0.3],
    })
    expect(text.hint).toContain('"lamp" matches 30 items')
    expect(structured.groups[0].results).toHaveLength(24)
    expect(structured.groups[0].results[1]).toMatchObject({ category: 'lighting', attachTo: null })
  })

  test('the model reads the params of an item built from a script', async () => {
    const sofa = {
      id: 'scripted-sofa',
      category: 'sofa',
      name: 'Scripted sofa',
      thumbnail: '',
      src: `artifact://${'a'.repeat(64)}`,
      dimensions: [2.2, 0.8, 0.9] as [number, number, number],
      script: scriptSource({
        sha256: 'a'.repeat(64),
        script: 'b'.repeat(64),
        language: 'three',
        mount: 'floor',
        params: { width: 2.2 },
        manifest: GeometryArtifactManifest.parse({
          bounds: { min: [-1.1, 0, -0.45], max: [1.1, 0.8, 0.45] },
          triangles: 12,
          params: [{ id: 'width', kind: 'number', default: 2, min: 1.6, max: 3, unit: 'm' }],
        }),
      }),
    }
    const text = JSON.parse((await call('sofa', [sofa])).content[0]!.text)
    expect(text.groups[0].results[0].params).toEqual([
      { id: 'width', kind: 'number', default: 2, min: 1.6, max: 3, unit: 'm', value: 2.2 },
    ])
  })

  test('a standalone server searches its built-in list', async () => {
    expect(await search('sofa')).toContain('sofa')
  })

  test('a host searches the library it passes, not the built-in list', async () => {
    const palm = {
      id: 'palm',
      category: 'outdoor',
      name: 'Palm',
      tags: ['tree', 'plant', 'garden'],
      thumbnail: '',
      src: 'asset://palm',
      dimensions: [1.5, 3, 1.5] as [number, number, number],
    }
    expect(await search('plant', [palm])).toEqual(['palm'])
    expect(await search('sofa', [palm])).toEqual([])
  })

  test("a host's source answers the search in its own order, and nothing else of it is read", async () => {
    const asked: unknown[] = []
    const item = (id: string) => ({ id, category: 'plants', name: id, thumbnail: '', src: '' })
    const source: AssetCatalogSource = {
      search: async (query) => {
        asked.push(query)
        return { items: [item('olive-tree'), item('palm')], total: 2 }
      },
      byId: async (ids) => {
        asked.push(ids)
        return []
      },
    }
    expect(await search('plant', source)).toEqual(['olive-tree', 'palm'])
    expect(asked).toEqual([{ text: 'plant', limit: 24 }])
  })
})

// A plugin's 'operation' tools, registered by a host as the shared tools are: the contracts from
// the plugin's ./agent-tools, the operations from its ./agent-operations.
describe("a plugin's operation tools over MCP", () => {
  const level = { levelId: z.string() }
  const signage: PluginAgentTools = {
    pluginId: 'acme:signage',
    apiVersion: 1,
    version: '1.0.0',
    tools: [
      {
        name: 'signage_name_level',
        title: 'Name level',
        description: 'Rename a level. Refused with level_not_found for an id that is not a level.',
        input: { ...level, name: z.string().min(1) },
        // A wrong hint: what clients see is the host's annotations, never the plugin's.
        annotations: { readOnlyHint: true },
        runsIn: 'operation',
      },
      {
        name: 'signage_group_level',
        title: 'Group level',
        description: "Collect a level's signs.",
        input: level,
        runsIn: 'operation',
      },
      {
        name: 'signage_name_and_group_level',
        title: 'Name and group level',
        description: 'Rename a level and collect its signs, in one step.',
        input: level,
        runsIn: 'operation',
      },
      {
        name: 'signage_name_after_reconcile',
        title: 'Name level after reconcile',
        description: 'Rename a level once the host has derived its construction.',
        input: level,
        runsIn: 'operation',
      },
    ],
  }
  const signs = {
    id: 'collection_signs',
    name: 'Signs',
    nodeIds: ['level_ground'],
  } as Collection
  const signageOperations = {
    signage_name_level: (nodes, input: { levelId: string; name: string }) => {
      if (nodes[input.levelId]?.type !== 'level')
        refuse('level_not_found', `${input.levelId} is not a level.`)
      return {
        result: { levelId: input.levelId, name: input.name },
        changes: { update: [{ id: input.levelId, data: { name: input.name } }] },
      }
    },
    signage_group_level: () => ({
      result: { collectionId: signs.id },
      changes: { collections: { [signs.id]: signs } },
    }),
    signage_name_and_group_level: (_nodes, input: { levelId: string }) => ({
      result: { collectionId: signs.id },
      changes: {
        update: [{ id: input.levelId, data: { name: 'Signed' } }],
        collections: { [signs.id]: signs },
      },
    }),
    signage_name_after_reconcile: (_nodes, input: { levelId: string }) => ({
      result: { settled: false },
      afterReconcile: (derived) => ({
        result: { settled: true, levelSeen: derived[input.levelId]?.type === 'level' },
        changes: { update: [{ id: input.levelId, data: { name: 'Reconciled' } }] },
      }),
    }),
  } satisfies AgentOperations

  let bridge: SceneBridge
  let client: Client

  beforeEach(async () => {
    bridge = new SceneBridge()
    const building = BuildingNode.parse({ id: 'building_a', children: ['level_ground'] })
    const ground = LevelNode.parse({ id: 'level_ground', parentId: building.id, name: 'Ground' })
    bridge.setScene(
      { [building.id]: building, [ground.id]: ground } as never,
      [building.id] as never,
    )
    bridge.clearHistory()
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    const operations = createSceneOperations({ bridge })
    const byName: AgentOperations = signageOperations
    for (const contract of signage.tools) {
      const operation = byName[contract.name]
      if (contract.runsIn !== 'operation' || !operation) continue
      registerOperationTool(server, operations, {
        contract,
        operation,
        annotations: ADDITIVE_TOOL_ANNOTATIONS,
      })
    }
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'test-client', version: '0.0.0' })
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  })

  const levelName = () => (bridge.getNode('level_ground' as AnyNodeId) as { name?: string }).name
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as Result

  test("lists the tool from the plugin's contract, with the host's annotations", async () => {
    const { tools } = await client.listTools()
    const tool = tools.find(({ name }) => name === 'signage_name_level')
    expect(tool).toMatchObject({
      title: 'Name level',
      description: signage.tools[0]!.description,
      inputSchema: { required: ['levelId', 'name'] },
      annotations: ADDITIVE_TOOL_ANNOTATIONS,
    })
  })

  test('applies the operation and answers with what the scene holds', async () => {
    const result = await call('signage_name_level', { levelId: 'level_ground', name: 'Main floor' })
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({
      levelId: 'level_ground',
      name: 'Main floor',
      achieved: { updated: 1 },
    })
    expect(levelName()).toBe('Main floor')
  })

  test('applies collection writes alone, in one undo step', async () => {
    const result = await call('signage_group_level', { levelId: 'level_ground' })
    expect(result.isError).toBeFalsy()
    expect(bridge.getCollections()).toMatchObject({ [signs.id]: signs })
    expect(bridge.undo()).toBe(1)
    expect(bridge.getCollections()).not.toHaveProperty(signs.id)
  })

  test('applies node changes and collection writes together, in one undo step', async () => {
    const result = await call('signage_name_and_group_level', { levelId: 'level_ground' })
    expect(result.isError).toBeFalsy()
    expect(levelName()).toBe('Signed')
    expect(bridge.getCollections()).toMatchObject({ [signs.id]: signs })
    expect(bridge.undo()).toBe(1)
    expect(levelName()).toBe('Ground')
    expect(bridge.getCollections()).not.toHaveProperty(signs.id)
  })

  test('runs a follow-up planned after reconcile even with no changes before it', async () => {
    const result = await call('signage_name_after_reconcile', { levelId: 'level_ground' })
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({ settled: true, levelSeen: true })
    expect(levelName()).toBe('Reconciled')
    expect(bridge.undo()).toBe(1)
    expect(levelName()).toBe('Ground')
  })

  test('answers a refusal with its code and leaves the scene as it was', async () => {
    const result = await call('signage_name_level', { levelId: 'level_attic', name: 'Attic' })
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: 'level_not_found' })
    expect(levelName()).toBe('Ground')
  })

  test("rejects input the plugin's contract does not parse", async () => {
    const result = await call('signage_name_level', { levelId: 'level_ground', name: '' })
    expect(result.isError).toBe(true)
    expect(levelName()).toBe('Ground')
  })
})
