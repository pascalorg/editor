import { expect, test } from 'bun:test'
import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { NextRequest } from 'next/server'
import { POST } from '../app/api/auth/login/route'
import { proxy } from '../proxy'
import { trustedClientAddress, trustedProxyHops } from './rate-limit'
import { validatePublicReadRateLimit, validateRateLimit } from './scene-api-security'
import {
  clearLoginFailures,
  LOGIN_DEVICE_COOKIE,
  loginRetryAfter,
  recordLoginFailure,
  SESSION_COOKIE,
  sessionPrincipal,
} from './self-host-auth'

/**
 * Stand-in for the Next.js 16.5.1 node server (the version this app depends on):
 * a client-supplied X-Forwarded-For is kept, and the socket address is written
 * only when that header is absent; proxy.ts then forwards the headers it was
 * given; the login route receives that request.
 */
const PLACEHOLDER_PASSWORD = 'placeholder'
const WRONG_PASSWORD = 'not-the-placeholder'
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
  const previousHops = process.env.PASCAL_TRUSTED_PROXY_HOPS
  process.env.PASCAL_ADMIN_PASSWORD = PLACEHOLDER_PASSWORD
  delete process.env.PASCAL_TRUSTED_PROXY_HOPS
  const server = await startLoginServer()
  try {
    const first = await sendLogin(
      server.port,
      { 'x-forwarded-for': STABLE_FORWARDED_FOR },
      PLACEHOLDER_PASSWORD,
    )
    expect(first.status).toBe(204)
    expect(setsAdminSession(first.setCookie)).toBe(true)

    let blockedOnStableAddress = false
    for (let attempt = 0; attempt < SAFETY_BOUND; attempt++) {
      const response = await sendLogin(
        server.port,
        { 'x-forwarded-for': STABLE_FORWARDED_FOR },
        WRONG_PASSWORD,
      )
      expect(response.seenForwardedFor).toBe(STABLE_FORWARDED_FOR)
      expect(setsAdminSession(response.setCookie)).toBe(false)
      if (response.status === 429) {
        blockedOnStableAddress = true
        break
      }
      expect(response.status).toBe(401)
    }
    expect(blockedOnStableAddress).toBe(true)
    // A sustained attack: push the shared backoff well past the time this test takes.
    for (let i = 0; i < 10; i++) recordLoginFailure('global')

    const bypasses = [
      { 'x-forwarded-for': '198.51.100.20' },
      { 'x-forwarded-for': `198.51.100.21, ${STABLE_FORWARDED_FOR}` },
      { 'x-real-ip': '198.51.100.22' },
    ]
    const results: { status: number; minted: boolean }[] = []
    for (const headers of bypasses) {
      const response = await sendLogin(server.port, headers, PLACEHOLDER_PASSWORD)
      if (headers['x-forwarded-for']) {
        expect(response.seenForwardedFor).toBe(headers['x-forwarded-for'])
      }
      results.push({ status: response.status, minted: setsAdminSession(response.setCookie) })
    }
    expect(results).toEqual(bypasses.map(() => ({ status: 429, minted: false })))
  } finally {
    clearLoginFailures('global')
    keepAliveAgent.destroy()
    await server.close()
    if (previous === undefined) delete process.env.PASCAL_ADMIN_PASSWORD
    else process.env.PASCAL_ADMIN_PASSWORD = previous
    if (previousHops !== undefined) process.env.PASCAL_TRUSTED_PROXY_HOPS = previousHops
  }
}, 20_000)

function sceneRequest(forwardedFor: string): Request {
  return new Request('https://editor.example/api/scenes/shared-project', {
    headers: { host: 'editor.example', 'x-forwarded-for': forwardedFor },
  })
}

// A small budget keeps this file from draining the instance-wide anonymous bucket
// that other test files in the same process share.
const SMALL_SCENE_API_LIMIT = '5'

test('scene API throttling does not restart when the client changes X-Forwarded-For', async () => {
  await withEnv(
    { PASCAL_TRUSTED_PROXY_HOPS: undefined, PASCAL_SCENE_API_RATE_LIMIT: SMALL_SCENE_API_LIMIT },
    () => {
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
    },
  )
})

async function withEnv(
  vars: Record<string, string | undefined>,
  run: () => void | Promise<void>,
): Promise<void> {
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]))
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(vars)
  try {
    await run()
  } finally {
    apply(previous)
  }
}

function login(password: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return POST(
    new Request('http://editor.example/api/auth/login', {
      method: 'POST',
      headers: { host: 'editor.example', 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ password }),
    }),
  )
}

async function failUntilThrottled(headers: Record<string, string>): Promise<Response> {
  for (let attempt = 0; attempt < SAFETY_BOUND; attempt++) {
    const response = await login(WRONG_PASSWORD, headers)
    if (response.status === 429) return response
    expect(response.status).toBe(401)
  }
  throw new Error('login was never throttled')
}

function deviceCookieFrom(response: Response): string {
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0] ?? '')
    .find((pair) => pair.startsWith(`${LOGIN_DEVICE_COOKIE}=`))
  if (!cookie) throw new Error('no device cookie')
  return cookie
}

test('PASCAL_TRUSTED_PROXY_HOPS picks the client address counted from the right', () => {
  const request = (forwardedFor?: string) =>
    new Request('http://editor.example/', {
      headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
    })
  const chain = '198.51.100.1, 203.0.113.7, 10.0.0.2'

  expect(trustedClientAddress(request(chain), {})).toBeNull()
  expect(trustedClientAddress(request(chain), { PASCAL_TRUSTED_PROXY_HOPS: '0' })).toBeNull()
  expect(trustedClientAddress(request(chain), { PASCAL_TRUSTED_PROXY_HOPS: '1' })).toBe('10.0.0.2')
  expect(trustedClientAddress(request(chain), { PASCAL_TRUSTED_PROXY_HOPS: '2' })).toBe(
    '203.0.113.7',
  )
  expect(trustedClientAddress(request('10.0.0.2'), { PASCAL_TRUSTED_PROXY_HOPS: '2' })).toBeNull()
  expect(trustedClientAddress(request(), { PASCAL_TRUSTED_PROXY_HOPS: '1' })).toBeNull()
  expect(trustedClientAddress(request('not-an-ip'), { PASCAL_TRUSTED_PROXY_HOPS: '1' })).toBeNull()

  // One host's IPv6 /64 is one client; IPv4-mapped addresses are their IPv4 address.
  const one = { PASCAL_TRUSTED_PROXY_HOPS: '1' }
  expect(trustedClientAddress(request('2001:db8:1:2::1'), one)).toBe('2001:db8:1:2::/64')
  expect(trustedClientAddress(request('2001:DB8:1:2:aaaa:bbbb:cccc:dddd'), one)).toBe(
    '2001:db8:1:2::/64',
  )
  expect(trustedClientAddress(request('2001:db8:1:3::1'), one)).toBe('2001:db8:1:3::/64')
  expect(trustedClientAddress(request('::ffff:203.0.113.9'), one)).toBe('203.0.113.9')
  expect(trustedClientAddress(request('::1'), one)).toBe('0:0:0:0::/64')

  // Proxies that append the client port: every connection must map to the same key.
  expect(trustedClientAddress(request('203.0.113.9:51234'), one)).toBe('203.0.113.9')
  expect(trustedClientAddress(request('203.0.113.9:51235'), one)).toBe('203.0.113.9')
  expect(trustedClientAddress(request('[2001:db8:1:2::1]:51234'), one)).toBe('2001:db8:1:2::/64')
  expect(trustedClientAddress(request('[2001:db8:1:2::1]'), one)).toBe('2001:db8:1:2::/64')
  for (const garbage of ['203.0.113.9:', '999.0.113.9', '[nope]:80', 'host:80', '1.2.3.4:5:6']) {
    expect(trustedClientAddress(request(garbage), one)).toBeNull()
  }

  // A zone identifier names an interface, not a client: same key as the bare address.
  const bare = (address: string) => trustedClientAddress(request(address), one)
  expect(bare('fe80::1%eth0')).toBe(bare('fe80::1'))
  expect(bare('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
  expect(bare('[fe80::1%25eth0]:443')).toBe(bare('fe80::1'))
  expect(bare('1:2:3:4:5:6:7:8%1.2.3.4')).toBe(bare('1:2:3:4:5:6:7:8'))
  expect(bare('1:2:3:4:5:6:7:8%1.2.3.4')).toBe('1:2:3:4::/64')
  expect(bare('::ffff:203.0.113.9%eth0')).toBe('203.0.113.9')

  // Malformed entries never throw; they fall back to the instance-wide budget.
  for (const malformed of [
    '%eth0',
    '[%25eth0]:80',
    '1:2:3:4:5:6:7:8:1.2.3.4',
    '1:2:3:4:5:6:7:8:9%eth0',
    ':::1%eth0',
    'fe80::1::2%eth0',
  ]) {
    expect(() => bare(malformed)).not.toThrow()
    expect(bare(malformed)).toBeNull()
  }

  for (const invalid of ['abc', '-1', '1.5', '1e2', '99']) {
    expect(trustedProxyHops({ PASCAL_TRUSTED_PROXY_HOPS: invalid })).toBe(0)
  }
  expect(trustedProxyHops({ PASCAL_TRUSTED_PROXY_HOPS: ' 3 ' })).toBe(3)
})

test('login backoff starts after a few failures, doubles, caps, and expires', () => {
  const key = 'test:backoff'
  const t0 = 1_000_000
  try {
    for (let i = 0; i < 5; i++) recordLoginFailure(key, t0)
    expect(loginRetryAfter(key, t0)).toBe(0)

    recordLoginFailure(key, t0)
    expect(loginRetryAfter(key, t0)).toBe(1)
    expect(loginRetryAfter(key, t0 + 1_000)).toBe(0)

    recordLoginFailure(key, t0 + 1_000)
    expect(loginRetryAfter(key, t0 + 1_000)).toBe(2)

    for (let i = 0; i < 20; i++) recordLoginFailure(key, t0 + 2_000)
    expect(loginRetryAfter(key, t0 + 2_000)).toBe(300)
    expect(loginRetryAfter(key, t0 + 2_000 + 300_000)).toBe(0)

    // Failures are forgotten after a quiet spell: the budget starts over.
    const later = t0 + 2_000 + 16 * 60_000
    recordLoginFailure(key, later)
    expect(loginRetryAfter(key, later)).toBe(0)
  } finally {
    clearLoginFailures(key)
  }
})

test('only wrong passwords count: successful and malformed logins never throttle', async () => {
  await withEnv(
    { PASCAL_ADMIN_PASSWORD: PLACEHOLDER_PASSWORD, PASCAL_TRUSTED_PROXY_HOPS: '1' },
    async () => {
      const headers = { 'x-forwarded-for': '203.0.113.30' }
      try {
        for (let i = 0; i < 30; i++) {
          expect((await login(PLACEHOLDER_PASSWORD, headers)).status).toBe(204)
        }
        for (let i = 0; i < 30; i++) {
          expect((await login(42, headers)).status).toBe(400)
        }
        for (let i = 0; i < 5; i++) {
          expect((await login(WRONG_PASSWORD, headers)).status).toBe(401)
        }
        // A successful login resets the key, so five more failures are free again.
        expect((await login(PLACEHOLDER_PASSWORD, headers)).status).toBe(204)
        for (let i = 0; i < 5; i++) {
          expect((await login(WRONG_PASSWORD, headers)).status).toBe(401)
        }
        const throttled = await failUntilThrottled(headers)
        expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
      } finally {
        clearLoginFailures('address:203.0.113.30')
      }
    },
  )
})

test('behind a trusted proxy, one client guessing does not lock out another', async () => {
  await withEnv(
    { PASCAL_ADMIN_PASSWORD: PLACEHOLDER_PASSWORD, PASCAL_TRUSTED_PROXY_HOPS: '1' },
    async () => {
      try {
        await failUntilThrottled({ 'x-forwarded-for': '198.51.100.40' })
        for (let i = 0; i < 20; i++) recordLoginFailure('address:198.51.100.40')

        // Rewriting the client-controlled part of the chain does not escape the backoff.
        const spoofed = await login(PLACEHOLDER_PASSWORD, {
          'x-forwarded-for': '203.0.113.99, 198.51.100.40',
        })
        expect(spoofed.status).toBe(429)
        expect(setsAdminSession(spoofed.headers.get('set-cookie'))).toBe(false)

        const admin = await login(PLACEHOLDER_PASSWORD, { 'x-forwarded-for': '203.0.113.41' })
        expect(admin.status).toBe(204)
        expect(setsAdminSession(admin.headers.get('set-cookie'))).toBe(true)
      } finally {
        clearLoginFailures('address:198.51.100.40')
        clearLoginFailures('address:203.0.113.41')
      }
    },
  )
})

test('without a trusted proxy, a browser that signed in before is not locked out', async () => {
  await withEnv(
    { PASCAL_ADMIN_PASSWORD: PLACEHOLDER_PASSWORD, PASCAL_TRUSTED_PROXY_HOPS: undefined },
    async () => {
      try {
        const earlier = await login(PLACEHOLDER_PASSWORD)
        expect(earlier.status).toBe(204)
        const device = deviceCookieFrom(earlier)
        const deviceValue = device.slice(`${LOGIN_DEVICE_COOKIE}=`.length)
        expect(
          sessionPrincipal(
            new Request('https://editor.example/', {
              headers: { cookie: `${SESSION_COOKIE}=${deviceValue}` },
            }),
          ),
        ).toBeNull()

        await failUntilThrottled({ 'x-forwarded-for': '198.51.100.50' })
        for (let i = 0; i < 20; i++) recordLoginFailure('global')
        expect((await login(PLACEHOLDER_PASSWORD)).status).toBe(429)

        const admin = await login(PLACEHOLDER_PASSWORD, { cookie: device })
        expect(admin.status).toBe(204)
        expect(setsAdminSession(admin.headers.get('set-cookie'))).toBe(true)

        // Re-encoded copies of a valid device cookie are not new budgets.
        const [, issuedAt, signature] = deviceValue.split('.')
        for (const variant of [
          `${deviceValue}.x`,
          `1.0${issuedAt}.${signature}`,
          `1.${issuedAt}abc.${signature}`,
        ]) {
          const response = await login(WRONG_PASSWORD, {
            cookie: `${LOGIN_DEVICE_COOKIE}=${variant}`,
          })
          expect(response.status).toBe(429)
        }

        // A forged device cookie falls back to the throttled instance budget.
        const forged = await login(PLACEHOLDER_PASSWORD, {
          cookie: `${LOGIN_DEVICE_COOKIE}=1.${Math.floor(Date.now() / 1000)}.forged`,
        })
        expect(forged.status).toBe(429)
      } finally {
        clearLoginFailures('global')
      }
    },
  )
})

function publicRead(forwardedFor?: string): Request {
  return new Request('https://editor.example/api/scenes/shared-project/public', {
    headers: {
      host: 'editor.example',
      ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
    },
  })
}

test('public reads have their own budget, separate from the scene API and login', async () => {
  await withEnv(
    { PASCAL_TRUSTED_PROXY_HOPS: undefined, PASCAL_SCENE_API_RATE_LIMIT: SMALL_SCENE_API_LIMIT },
    () => {
      for (let i = 0; i < 400 && !validateRateLimit(sceneRequest('203.0.113.60')); i++) {}
      expect(validateRateLimit(sceneRequest('203.0.113.60'))).not.toBeNull()
      for (let i = 0; i < 20; i++) recordLoginFailure('global')
      try {
        // The instance-wide fallback is generous: far more than one client's scene API budget.
        for (let i = 0; i < 1_000; i++) {
          expect(validatePublicReadRateLimit(publicRead('203.0.113.60'))).toBeNull()
        }
      } finally {
        clearLoginFailures('global')
      }
    },
  )
})

test('behind a trusted proxy, one client cannot starve public reads for others', async () => {
  await withEnv({ PASCAL_TRUSTED_PROXY_HOPS: '1', PASCAL_SCENE_API_RATE_LIMIT: undefined }, () => {
    let throttled: Response | null = null
    for (let i = 0; i < 1_000 && !throttled; i++) {
      throttled = validatePublicReadRateLimit(publicRead('203.0.113.70, 198.51.100.70'))
    }
    expect(throttled?.status).toBe(429)
    expect(Number(throttled?.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    expect(validatePublicReadRateLimit(publicRead('203.0.113.71, 198.51.100.70'))).not.toBeNull()
    expect(validatePublicReadRateLimit(publicRead('198.51.100.71'))).toBeNull()
  })
})

test('behind a trusted proxy, scene API budgets are per client', async () => {
  await withEnv({ PASCAL_TRUSTED_PROXY_HOPS: '1', PASCAL_SCENE_API_RATE_LIMIT: undefined }, () => {
    let throttled: Response | null = null
    for (let i = 0; i < 400 && !throttled; i++) {
      throttled = validateRateLimit(sceneRequest('198.51.100.80'))
    }
    expect(throttled?.status).toBe(429)
    expect(validateRateLimit(sceneRequest('203.0.113.1, 198.51.100.80'))).not.toBeNull()
    expect(validateRateLimit(sceneRequest('198.51.100.81'))).toBeNull()
  })
})
