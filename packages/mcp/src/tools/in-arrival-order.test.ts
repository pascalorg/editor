import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { SceneBridge } from '../bridge/scene-bridge'
import { createPascalMcpServer } from '../server'
import { InMemorySceneStore } from './scene-lifecycle/test-utils'

describe('a session answers tool calls in arrival order', () => {
  let bridge: SceneBridge
  let store: InMemorySceneStore
  let server: ReturnType<typeof createPascalMcpServer>
  let client: Client

  beforeEach(async () => {
    bridge = new SceneBridge()
    bridge.setScene({}, [])
    bridge.loadDefault()
    store = new InMemorySceneStore()
    server = createPascalMcpServer({ bridge, store })
  })

  afterEach(async () => {
    await client.close()
    await server.close()
  })

  async function connect(capabilities = {}) {
    client = new Client({ name: 'arrival-order-test', version: '0.0.0' }, { capabilities })
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  }

  test('walls added without waiting are each saved once', async () => {
    await connect()
    const saved = await client.callTool({ name: 'save_scene', arguments: { name: 'Parallel' } })
    expect(saved.isError).toBeFalsy()
    const levelId = Object.values(bridge.getNodes()).find((node) => node.type === 'level')!.id

    const answers = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        client.callTool({
          name: 'add_wall',
          arguments: { levelId, start: [0, index * 3], end: [4, index * 3] },
        }),
      ),
    )

    expect(answers.map((answer) => answer.isError ?? false)).toEqual(Array(6).fill(false))
    const [meta] = await store.list()
    const stored = await store.load(meta!.id)
    expect(Object.values(stored!.graph.nodes).filter((node) => node.type === 'wall')).toHaveLength(
      6,
    )
  })

  test('a failed call does not hold up the next, and a cancelled one never runs', async () => {
    const ran: string[] = []
    const first = Promise.withResolvers<void>()
    server.registerTool('probe', { inputSchema: z.object({ id: z.string() }) }, async ({ id }) => {
      ran.push(`${id} starts`)
      if (id === 'first') await first.promise
      ran.push(`${id} ends`)
      if (id === 'second') throw new Error('second failed')
      return { content: [{ type: 'text', text: id }] }
    })
    await connect()
    const call = (id: string, signal?: AbortSignal) =>
      client.callTool({ name: 'probe', arguments: { id } }, { signal })

    const cancel = new AbortController()
    const calls = [call('first'), call('second')]
    const cancelled = call('cancelled', cancel.signal)
    const last = call('last')
    // Cancelled once the server holds it, and told so before its turn could come.
    await Bun.sleep(10)
    cancel.abort()
    await expect(cancelled).rejects.toThrow()
    await Bun.sleep(10)
    first.resolve()

    expect((await calls[0])!.isError).toBeFalsy()
    expect((await calls[1])!.isError).toBe(true)
    expect((await last).isError).toBeFalsy()
    expect(ran).toEqual([
      'first starts',
      'first ends',
      'second starts',
      'second ends',
      'last starts',
      'last ends',
    ])
  })

  test('a call the SDK reads more slowly keeps its place', async () => {
    const ran: string[] = []
    server.registerTool('probe', { inputSchema: z.object({ id: z.string() }) }, async ({ id }) => {
      ran.push(id)
      return { content: [{ type: 'text', text: id }] }
    })
    await connect()
    await Promise.all([
      client.callTool({ name: 'probe', arguments: { id: 'a' }, requestState: 'round 2' } as never),
      client.callTool({ name: 'probe', arguments: { id: 'b' } }),
    ])
    expect(ran).toEqual(['a', 'b'])
  })

  const photo = {
    model: 'mock-model',
    role: 'assistant',
    content: {
      type: 'text',
      text: JSON.stringify({
        walls: [{ start: [0, 0], end: [5, 0] }],
        rooms: [],
        approximateDimensions: { widthM: 5, depthM: 4 },
        confidence: 0.8,
      }),
    },
  }
  const photoCall = { name: 'photo_to_scene', arguments: { image: 'aGVsbG8=', name: 'From photo' } }

  test('a client may call tools while it answers photo_to_scene', async () => {
    let nested: unknown
    await connect({ sampling: {} })
    client.setRequestHandler('sampling/createMessage', async () => {
      nested = await client.callTool({ name: 'list_levels', arguments: {} })
      return photo as never
    })
    const made = await client.callTool(photoCall, { timeout: 2_000 })
    expect(made.isError).toBeFalsy()
    expect(nested).toMatchObject({ structuredContent: { levels: expect.any(Array) } })
  })

  test('photo_to_scene cancelled while the client looks leaves the scene alone', async () => {
    const asked = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()
    await connect({ sampling: {} })
    client.setRequestHandler('sampling/createMessage', async () => {
      asked.resolve()
      await answer.promise
      return photo as never
    })
    const before = Object.keys(bridge.getNodes())
    const cancel = new AbortController()
    const call = client.callTool(photoCall, { signal: cancel.signal })
    await asked.promise
    cancel.abort()
    await expect(call).rejects.toThrow()
    answer.resolve()
    await Bun.sleep(20)
    expect(Object.keys(bridge.getNodes())).toEqual(before)
    expect(await store.list()).toEqual([])
  })

  test('photo_to_scene keeps an edit made while the client looked', async () => {
    await connect({ sampling: {} })
    client.setRequestHandler('sampling/createMessage', async () => {
      const { structuredContent } = await client.callTool({ name: 'list_levels', arguments: {} })
      const { levels } = structuredContent as { levels: { id: string }[] }
      const wall = { levelId: levels[0]!.id, start: [0, 0], end: [4, 0] }
      await client.callTool({ name: 'add_wall', arguments: wall })
      return photo as never
    })
    const made = await client.callTool({
      name: 'photo_to_scene',
      arguments: { image: 'aGVsbG8=', save: false },
    })
    expect(made.isError).toBe(true)
    expect(JSON.stringify(made.content)).toContain('scene_changed')
    expect(Object.values(bridge.getNodes()).filter((node) => node.type === 'wall')).toHaveLength(1)
  })

  test('a resource read waits for the calls before it', async () => {
    const running = Promise.withResolvers<void>()
    const ran: string[] = []
    server.registerTool('probe', { inputSchema: z.object({}) }, async () => {
      await running.promise
      ran.push('call')
      return { content: [] }
    })
    await connect()
    const call = client.callTool({ name: 'probe', arguments: {} })
    const read = client.readResource({ uri: 'pascal://scene/current' }).then(() => ran.push('read'))
    await Bun.sleep(10)
    expect(ran).toEqual([])
    running.resolve()
    await Promise.all([call, read])
    expect(ran).toEqual(['call', 'read'])
  })
})
