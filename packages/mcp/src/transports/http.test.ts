import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Client, SdkErrorCode, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { McpServer } from '@modelcontextprotocol/server'
import { SceneBridge } from '../bridge/scene-bridge'
import { createPascalMcpServer } from '../server'
import { connectHttp, type HttpTransportHandle } from './http'

let bridge: SceneBridge
let server: McpServer
let handle: HttpTransportHandle | null = null

beforeEach(() => {
  bridge = new SceneBridge()
  bridge.loadDefault()
  server = createPascalMcpServer({ bridge })
})

afterEach(async () => {
  if (handle) {
    await handle.close()
    handle = null
  }
})

test('connectHttp listens on the given port and accepts MCP traffic', async () => {
  // Port 0 → OS assigns an ephemeral port.
  handle = await connectHttp(() => server, 0)
  expect(handle.port).toBeGreaterThan(0)

  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const clientTransport = new StreamableHTTPClientTransport(url)
  const client = new Client({ name: 'http-test-client', version: '0.0.0' })

  try {
    await client.connect(clientTransport)
    const tools = await client.listTools()
    expect(Array.isArray(tools.tools)).toBe(true)
  } finally {
    await client.close()
  }
})

test('connectHttp serves a negotiating client the 2025 sessionful protocol', async () => {
  handle = await connectHttp(() => server, 0)
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const client = new Client(
    { name: 'http-test-client', version: '0.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  )

  try {
    await client.connect(new StreamableHTTPClientTransport(url))
    expect(client.getProtocolEra()).toBe('legacy')
    expect(client.getNegotiatedProtocolVersion()?.startsWith('2025-')).toBe(true)
    const tools = await client.listTools()
    expect(tools.tools.some((tool) => tool.name === 'get_scene')).toBe(true)
  } finally {
    await client.close()
  }
})

test('connectHttp refuses a client pinned to 2026-07-28', async () => {
  handle = await connectHttp(() => server, 0)
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const client = new Client(
    { name: 'http-test-client', version: '0.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  )

  try {
    await expect(client.connect(new StreamableHTTPClientTransport(url))).rejects.toMatchObject({
      code: SdkErrorCode.EraNegotiationFailed,
    })
  } finally {
    await client.close()
  }
})

test('connectHttp close() stops the server', async () => {
  handle = await connectHttp(() => server, 0)
  const port = handle.port
  await handle.close()
  handle = null

  // A fresh fetch to the old port should fail (connection refused).
  let didConnect = false
  try {
    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(500),
    })
    didConnect = true
  } catch {
    didConnect = false
  }
  expect(didConnect).toBe(false)
})

test('connectHttp requires auth when binding a non-loopback host', async () => {
  await expect(connectHttp(() => server, 0, { host: '0.0.0.0' })).rejects.toThrow(
    /requires PASCAL_MCP_HTTP_TOKEN/,
  )
})

test('connectHttp rejects unauthenticated requests when a token is configured', async () => {
  handle = await connectHttp(() => server, 0, { authToken: 'secret' })

  const response = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })

  expect(response.status).toBe(401)
})

test('connectHttp without a token answers only its own and configured host names', async () => {
  handle = await connectHttp(() => server, 0, { allowedOrigins: ['http://devbox.example:8787'] })
  const url = `http://127.0.0.1:${handle.port}/mcp`
  // A site that points its name at 127.0.0.1 (DNS rebinding) sends that name as Host and Origin.
  const send = (host: string, method = 'GET') =>
    fetch(url, { method, headers: { host, origin: `http://${host}` } })

  const rebound = await send(`evil.example:${handle.port}`)
  expect(rebound.status).toBe(403)
  expect(await rebound.json()).toEqual({ error: 'host_not_allowed' })
  expect(rebound.headers.get('access-control-allow-origin')).toBeNull()
  expect((await send(`evil.example:${handle.port}`, 'OPTIONS')).status).toBe(403)

  for (const host of [
    `127.0.0.1:${handle.port}`,
    `localhost:${handle.port}`,
    `[::1]:${handle.port}`,
    'devbox.example:8787',
  ]) {
    const response = await send(host)
    expect(await response.json()).toEqual({ error: 'session_required' })
  }
})

test('connectHttp with a token answers under any host name', async () => {
  handle = await connectHttp(() => server, 0, { authToken: 'secret' })
  const response = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
    headers: { host: 'pascal.example', authorization: 'Bearer secret' },
  })

  expect(await response.json()).toEqual({ error: 'session_required' })
})

test('connectHttp handles allowed CORS preflight', async () => {
  handle = await connectHttp(() => server, 0, {
    authToken: 'secret',
    allowedOrigins: ['https://app.example'],
  })

  const response = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example',
      'access-control-request-method': 'POST',
    },
  })

  expect(response.status).toBe(204)
  expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example')
})

test('connectHttp serves authenticated supervisor health', async () => {
  handle = await connectHttp(() => server, 0, {
    authToken: 'secret',
    health: { version: '1.2.3', instanceId: 'instance-1' },
  })

  const response = await fetch(`http://127.0.0.1:${handle.port}/health`, {
    headers: { authorization: 'Bearer secret' },
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    status: 'ok',
    app: 'mcp',
    version: '1.2.3',
    instanceId: 'instance-1',
  })
})

test('connectHttp returns a full tool result in a session and refuses it after DELETE', async () => {
  handle = await connectHttp(() => server, 0)
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const transport = new StreamableHTTPClientTransport(url)
  const client = new Client({ name: 'http-session-client', version: '0.0.0' })

  try {
    await client.connect(transport)
    const sessionId = transport.sessionId
    expect(sessionId).toBeString()

    const scene = await client.callTool({ name: 'get_scene', arguments: {} })
    expect(scene.isError).toBeFalsy()
    expect(JSON.stringify(scene.content).length).toBeGreaterThan(200)

    await transport.terminateSession()
    const stale = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(stale.status).toBe(400)
    expect(await stale.json()).toEqual({ error: 'invalid_session' })
  } finally {
    await client.close()
  }
})

test('connectHttp isolates simultaneous client sessions', async () => {
  handle = await connectHttp(() => {
    const sessionBridge = new SceneBridge()
    sessionBridge.loadDefault()
    return createPascalMcpServer({ bridge: sessionBridge })
  }, 0)
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`)
  const first = new Client({ name: 'first-client', version: '0.0.0' })
  const second = new Client({ name: 'second-client', version: '0.0.0' })

  try {
    await Promise.all([
      first.connect(new StreamableHTTPClientTransport(url)),
      second.connect(new StreamableHTTPClientTransport(url)),
    ])
    const [firstTools, secondTools] = await Promise.all([first.listTools(), second.listTools()])
    expect(firstTools.tools.length).toBeGreaterThan(0)
    expect(secondTools.tools.length).toBe(firstTools.tools.length)
  } finally {
    await Promise.all([first.close(), second.close()])
  }
})
