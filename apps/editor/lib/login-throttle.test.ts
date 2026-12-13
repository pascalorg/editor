import { expect, test } from 'bun:test'
import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { NextRequest } from 'next/server'
import { POST } from '../app/api/auth/login/route'
import { proxy } from '../proxy'
import { validateRateLimit } from './scene-api-security'
import { SESSION_COOKIE, sessionPrincipal } from './self-host-auth'

/**
 * Stand-in for the Next.js 16.5.1 node server (the version this app depends on):
 * a client-supplied X-Forwarded-For is kept, and the socket address is written
 * only when that header is absent; proxy.ts then forwards the headers it was
 * given; the login route receives that request.
 */
const PLACEHOLDER_PASSWORD = 'placeholder'
const SAFETY_BOUND = 80

const STABLE_FORWARDED_FOR = '203.0.113.10'

function setsAdminSession(setCookie: string | null): boolean {
  if (!setCookie) return false
  const pair = setCookie.split(';')[0] ?? ''
  const prefix = `${SESSION_COOKIE}=`
  if (!pair.startsWith(prefix)) return false
  const value = pair.slice(prefix.length)
  if (!value) return false
  return (
    sessionPrincipal(
      new Request('https://editor.example/api/scenes', {
        headers: { host: 'editor.example', cookie: `${SESSION_COOKIE}=${value}` },
      }),
    ) === 'admin'
  )
}

function nodeHeadersFrom(
  source: Iterable<[string, string | string[] | undefined]>,
): Record<string, string | string[] | undefined> {
  const headers: Record<string, string | string[] | undefined> = {}
  for (const [key, value] of source) {
    if (value === undefined) continue
    headers[key.toLowerCase()] = value
  }
  return headers
}

function toWebHeaders(nodeHeaders: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value == null) continue
    const values = Array.isArray(value) ? value : [value]
    for (const entry of values) headers.append(key, entry)
  }
  return headers
}

function applyProxyOverrides(
  nodeHeaders: Record<string, string | string[] | undefined>,
  proxyResponse: Response,
): void {
  const middlewareHeaders = nodeHeadersFrom(proxyResponse.headers)
  const override = middlewareHeaders['x-middleware-override-headers']
  if (typeof override !== 'string') return
  const overridden = new Set(override.split(',').map((key) => key.trim()))
  for (const key of Object.keys(nodeHeaders)) {
    if (!overridden.has(key)) delete nodeHeaders[key]
  }
  for (const key of overridden) {
    const newValue = middlewareHeaders[`x-middleware-request-${key}`]
    if (nodeHeaders[key] !== newValue) {
      nodeHeaders[key] = newValue === null ? undefined : newValue
    }
  }
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

type AttemptResult = {
  status: number
  setCookie: string | null
  seenForwardedFor: string | null
}

async function startLoginServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const remoteAddress = req.socket.remoteAddress
    const body = await readBody(req)
    // Next 16.5.1 base-server handleRequestImpl: keep a client X-Forwarded-For.
    const nodeHeaders = nodeHeadersFrom(Object.entries(req.headers))
    nodeHeaders['x-forwarded-for'] ??= remoteAddress

    const forwardedHeaders = toWebHeaders(nodeHeaders)
    const proxyResponse = proxy(
      new NextRequest('http://editor.example/api/auth/login', {
        method: 'POST',
        headers: forwardedHeaders,
        body,
      }),
    )
    if (proxyResponse.headers.get('x-middleware-next') !== '1') {
      res.writeHead(proxyResponse.status)
      res.end()
      return
    }
    applyProxyOverrides(nodeHeaders, proxyResponse)

    const routeHeaders = toWebHeaders(nodeHeaders)
    const routeResponse = await POST(
      new Request('http://editor.example/api/auth/login', {
        method: 'POST',
        headers: routeHeaders,
        body,
      }),
    )
    const setCookie = routeResponse.headers.get('set-cookie')
    if (setCookie) res.setHeader('set-cookie', setCookie)
    res.setHeader('x-test-seen-x-forwarded-for', routeHeaders.get('x-forwarded-for') ?? '')
    res.writeHead(routeResponse.status)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  return {
    port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

function sendLogin(
  port: number,
  headers: Record<string, string>,
  password: string,
): Promise<AttemptResult> {
  const body = JSON.stringify({ password })
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/auth/login',
        agent: keepAliveAgent,
        headers: {
          host: 'editor.example',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          connection: 'keep-alive',
          ...headers,
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => {
          const raw = res.headers['set-cookie']
          const setCookie = Array.isArray(raw) ? raw.join('; ') : (raw ?? null)
          const seen = res.headers['x-test-seen-x-forwarded-for']
          resolve({
            status: res.statusCode ?? 0,
            setCookie,
            seenForwardedFor: Array.isArray(seen) ? (seen[0] ?? null) : (seen ?? null),
          })
        })
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 })

test('spoofed client addresses do not reset login throttling or issue a session', async () => {
  const previous = process.env.PASCAL_ADMIN_PASSWORD
  process.env.PASCAL_ADMIN_PASSWORD = PLACEHOLDER_PASSWORD
  const server = await startLoginServer()
  try {
    let blockedOnStableAddress = false
    for (let attempt = 0; attempt < SAFETY_BOUND; attempt++) {
      const response = await sendLogin(
        server.port,
        { 'x-forwarded-for': STABLE_FORWARDED_FOR },
        PLACEHOLDER_PASSWORD,
      )
      expect(response.seenForwardedFor).toBe(STABLE_FORWARDED_FOR)
      if (!setsAdminSession(response.setCookie)) {
        blockedOnStableAddress = true
        break
      }
    }
    expect(blockedOnStableAddress).toBe(true)

    const bypasses = [
      { 'x-forwarded-for': '198.51.100.20' },
      { 'x-forwarded-for': `198.51.100.21, ${STABLE_FORWARDED_FOR}` },
      { 'x-real-ip': '198.51.100.22' },
    ]
    const minted: boolean[] = []
    for (const headers of bypasses) {
      const response = await sendLogin(server.port, headers, PLACEHOLDER_PASSWORD)
      if (headers['x-forwarded-for']) {
        expect(response.seenForwardedFor).toBe(headers['x-forwarded-for'])
      }
      minted.push(setsAdminSession(response.setCookie))
    }
    expect(minted).toEqual([false, false, false])
  } finally {
    keepAliveAgent.destroy()
    await server.close()
    if (previous === undefined) delete process.env.PASCAL_ADMIN_PASSWORD
    else process.env.PASCAL_ADMIN_PASSWORD = previous
  }
}, 20_000)

function sceneRequest(forwardedFor: string): Request {
  return new Request('https://editor.example/api/scenes/shared-project', {
    headers: { host: 'editor.example', 'x-forwarded-for': forwardedFor },
  })
}

test('scene API throttling does not restart when the client changes X-Forwarded-For', () => {
  const stable = '203.0.113.50'
  let blocked = false
  for (let attempt = 0; attempt < 400; attempt++) {
    if (validateRateLimit(sceneRequest(stable))) {
      blocked = true
      break
    }
  }
  expect(blocked).toBe(true)
  expect(validateRateLimit(sceneRequest('198.51.100.60'))).not.toBeNull()
  expect(validateRateLimit(sceneRequest(`198.51.100.61, ${stable}`))).not.toBeNull()
})
