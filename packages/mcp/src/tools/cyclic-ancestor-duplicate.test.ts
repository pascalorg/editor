import { describe, expect, test } from 'bun:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { cyclicAncestorScene, STORED_CYCLE_ID } from './cyclic-ancestor-scene'

const RETURN_BOUND_MS = 4_000

type SceneNodes = Record<string, { parentId?: string | null }>

function parentChainCycles(nodes: SceneNodes, id: string): boolean {
  const seen = new Set<string>()
  let parent = nodes[id]?.parentId
  while (typeof parent === 'string') {
    if (seen.has(parent)) return true
    seen.add(parent)
    parent = nodes[parent]?.parentId ?? null
  }
  return false
}

function sceneNodes(result: { content: unknown; structuredContent?: unknown }): SceneNodes {
  const structured = result.structuredContent as { nodes?: SceneNodes } | undefined
  if (structured?.nodes) return structured.nodes
  const text = (result.content as { type: string; text?: string }[]).find(
    (part) => part.type === 'text',
  )
  const parsed = JSON.parse(text?.text ?? '{}') as { nodes?: SceneNodes }
  return parsed.nodes ?? {}
}

function textPayload(result: { content: unknown }): Record<string, unknown> {
  const text = (result.content as { type: string; text?: string }[]).find(
    (part) => part.type === 'text',
  )
  return JSON.parse(text?.text ?? '{}') as Record<string, unknown>
}

async function startServer() {
  const child = Bun.spawn(
    [process.execPath, new URL('./cyclic-ancestor-duplicate.harness.ts', import.meta.url).pathname],
    {
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  while (!buffered.includes('\n')) {
    const chunk = await reader.read()
    if (chunk.done) {
      const stderr = await new Response(child.stderr).text()
      throw new Error(`duplicate harness exited before listening\n${stderr}`)
    }
    buffered += decoder.decode(chunk.value)
  }
  const port = Number(/^LISTENING (\d+)/.exec(buffered)?.[1])
  if (!Number.isInteger(port))
    throw new Error(`duplicate harness did not publish a port: ${buffered}`)
  return {
    port,
    async stop() {
      child.kill(9)
      await child.exited
    },
  }
}

async function connect(port: number) {
  const client = new Client({ name: 'cyclic-ancestor-client', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)))
  return client
}

async function finishes(
  pending: Promise<{ isError?: boolean; content: unknown; structuredContent?: unknown }>,
): Promise<
  | { done: true; value: { isError?: boolean; content: unknown; structuredContent?: unknown } }
  | { done: false }
> {
  const settled = pending.then(
    (value) => value,
    () => ({ isError: true, content: [] as unknown }),
  )
  return Promise.race([
    settled.then((value) => ({ done: true as const, value })),
    new Promise<{ done: false }>((resolve) =>
      setTimeout(() => resolve({ done: false }), RETURN_BOUND_MS),
    ),
  ])
}

/**
 * Load the cyclic scene into this session. A load that refuses the cycle is a
 * successful defense. A load that keeps it must still leave duplicate able to return.
 */
async function loadCycle(client: Client, id: string) {
  const loaded = await client.callTool({ name: 'load_scene', arguments: { id } })
  if (loaded.isError) return { loaded: false as const, nodes: {} as SceneNodes }
  const scene = await client.callTool({ name: 'get_scene', arguments: {} })
  expect(scene.isError).toBeFalsy()
  return { loaded: true as const, nodes: sceneNodes(scene) }
}

async function duplicateMustReturn(
  session: Client,
  other: Client,
  tool: 'duplicate_node' | 'run_batch',
  nodesBefore: SceneNodes,
) {
  const arguments_ =
    tool === 'duplicate_node'
      ? { ids: ['wall_a'] }
      : { calls: [{ tool: 'duplicate_node', input: { ids: ['wall_a'] } }] }
  const duplicate = session.callTool({ name: tool, arguments: arguments_ })
  duplicate.catch(() => {})
  // The other session's read is in flight while duplicate is running.
  await new Promise((resolve) => setTimeout(resolve, 30))
  const otherRead = other.callTool({ name: 'get_scene', arguments: {} })
  otherRead.catch(() => {})
  const [duplicated, read] = await Promise.all([finishes(duplicate), finishes(otherRead)])
  expect({
    duplicateReturned: duplicated.done,
    otherSessionReturned: read.done,
  }).toEqual({ duplicateReturned: true, otherSessionReturned: true })
  if (!duplicated.done || !read.done) return
  expect(read.value.isError).toBeFalsy()
  if (duplicated.value.isError) {
    const after = await session.callTool({ name: 'get_scene', arguments: {} })
    expect(Object.keys(sceneNodes(after)).sort()).toEqual(Object.keys(nodesBefore).sort())
  }
}

describe('cyclic ancestors do not wedge duplicate', () => {
  test('a stored scene with a site cycle loads and duplicate_node returns without stalling another session', async () => {
    const server = await startServer()
    const session = await connect(server.port)
    const other = await connect(server.port)
    try {
      const stored = await loadCycle(session, STORED_CYCLE_ID)
      if (!stored.loaded) {
        const read = await finishes(other.callTool({ name: 'get_scene', arguments: {} }))
        expect(read.done).toBe(true)
        return
      }
      if (parentChainCycles(stored.nodes, 'wall_a'))
        await duplicateMustReturn(session, other, 'duplicate_node', stored.nodes)
      else {
        const copied = await finishes(
          session.callTool({ name: 'duplicate_node', arguments: { ids: ['wall_a'] } }),
        )
        expect(copied.done).toBe(true)
      }

      const saved = await session.callTool({
        name: 'save_scene',
        arguments: { name: 'Cycle', includeCurrentScene: false, graph: cyclicAncestorScene() },
      })
      if (saved.isError) return
      const id = textPayload(saved).id
      expect(typeof id).toBe('string')
      const reloaded = await loadCycle(session, id as string)
      if (!reloaded.loaded) {
        const read = await finishes(other.callTool({ name: 'get_scene', arguments: {} }))
        expect(read.done).toBe(true)
        return
      }
      if (parentChainCycles(reloaded.nodes, 'wall_a'))
        await duplicateMustReturn(session, other, 'duplicate_node', reloaded.nodes)
    } finally {
      await server.stop()
      await Promise.race([
        Promise.allSettled([session.close(), other.close()]),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ])
    }
  })

  test('run_batch duplicate_node on that loaded cycle returns without stalling another session', async () => {
    const server = await startServer()
    const session = await connect(server.port)
    const other = await connect(server.port)
    try {
      const stored = await loadCycle(session, STORED_CYCLE_ID)
      if (!stored.loaded) {
        const read = await finishes(other.callTool({ name: 'get_scene', arguments: {} }))
        expect(read.done).toBe(true)
        return
      }
      if (!parentChainCycles(stored.nodes, 'wall_a')) {
        const copied = await finishes(
          session.callTool({
            name: 'run_batch',
            arguments: { calls: [{ tool: 'duplicate_node', input: { ids: ['wall_a'] } }] },
          }),
        )
        expect(copied.done).toBe(true)
        return
      }
      await duplicateMustReturn(session, other, 'run_batch', stored.nodes)
    } finally {
      await server.stop()
      await Promise.race([
        Promise.allSettled([session.close(), other.close()]),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ])
    }
  })
})
