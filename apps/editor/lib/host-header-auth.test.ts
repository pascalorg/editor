import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { NextRequest } from 'next/server'
import { isSceneShared } from './scene-sharing'
import {
  __resetSceneStoreForTests,
  __setSceneStoreForTests,
  getSceneOperations,
} from './scene-store-server'
import { readSceneThumbnail, writeSceneThumbnail } from './scene-thumbnails'

/**
 * A non-loopback TCP client must not become the local operator by naming a
 * loopback host. Next 16.5.1 copies the client Host header onto the request
 * unchanged, and builds the request URL from the bind name: `0.0.0.0` for the
 * container (`HOSTNAME`, standalone server.js) or `localhost` when `next dev`
 * / `next start` are started without `-H` (`opts.hostname || 'localhost'`).
 * Forwarding headers are kept when the client sends them, so they are not a
 * peer address either.
 */

const SCENE_ID = 'host-header-scene'
const SCENE_NAME = 'Spoofed-host fixture'
const NODE_ID = 'node_spoof_fixture'
const GRAPH = {
  nodes: { [NODE_ID]: { id: NODE_ID, type: 'qa:box' } },
  rootNodeIds: [NODE_ID],
}
const OVERWRITE_NAME = 'Overwritten by spoof'
const RENAME_NAME = 'Renamed by spoof'
const THUMBNAIL_SEED = new TextEncoder().encode('thumbnail-seed-marker')
const THUMBNAIL_ATTACK = new TextEncoder().encode('thumbnail-attack-marker')
const ARTIFACT_SEED = new TextEncoder().encode('artifact-seed-marker')
const ARTIFACT_ATTACK = new TextEncoder().encode('artifact-attack-marker')
const ARTIFACT_SEED_SHA = createHash('sha256').update(ARTIFACT_SEED).digest('hex')
const ARTIFACT_ATTACK_SHA = createHash('sha256').update(ARTIFACT_ATTACK).digest('hex')

const REFUSAL = new Set([307, 401, 403, 503])

type AttackResult = { status: number; body: string; peer: string }

let dataDir: string
let port = 0
let server: http.Server
let urlHostname = '0.0.0.0'
let restoreEnv: () => void
let activeAbort: AbortController | undefined
const peers: string[] = []
const target = nonLoopbackAddress()

const savedEnv: Record<string, string | undefined> = {}

beforeAll(async () => {
  if (!target) return
  for (const key of [
    'PASCAL_ADMIN_PASSWORD',
    'PASCAL_AUTH',
    'PASCAL_SCENE_API_TOKEN',
    'PASCAL_SCENE_API_ORIGINS',
    'PASCAL_SCENE_API_RATE_LIMIT',
    'PASCAL_DB_PATH',
    'PASCAL_DATA_DIR',
  ]) {
    savedEnv[key] = process.env[key]
  }
  restoreEnv = () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  delete process.env.PASCAL_ADMIN_PASSWORD
  delete process.env.PASCAL_AUTH
  delete process.env.PASCAL_SCENE_API_TOKEN
  delete process.env.PASCAL_SCENE_API_ORIGINS
  delete process.env.PASCAL_DATA_DIR
  process.env.PASCAL_SCENE_API_RATE_LIMIT = '0'

  dataDir = await mkdtemp(join(tmpdir(), 'host-header-auth-'))
  process.env.PASCAL_DB_PATH = join(dataDir, 'pascal.db')

  __resetSceneStoreForTests()
  const { SqliteSceneStore } = await import('../../../packages/mcp/src/storage/sqlite-scene-store')
  const { createSceneOperations } = await import(
    '../../../packages/mcp/src/operations/scene-operations'
  )
  const { DiskArtifactStore } = await import(
    '../../../packages/mcp/src/storage/disk-artifact-store'
  )
  const store = new SqliteSceneStore({ env: process.env })
  __setSceneStoreForTests(store, createSceneOperations({ store }))
  await store.save({
    id: SCENE_ID,
    name: SCENE_NAME,
    projectId: null,
    graph: GRAPH as never,
  })
  await writeSceneThumbnail(SCENE_ID, THUMBNAIL_SEED)
  await new DiskArtifactStore(process.env.PASCAL_DB_PATH).put(ARTIFACT_SEED_SHA, ARTIFACT_SEED)

  server = http.createServer(async (incoming, outgoing) => {
    const peer = incoming.socket.remoteAddress ?? ''
    peers.push(peer)
    try {
      const chunks: Buffer[] = []
      for await (const chunk of incoming) chunks.push(chunk as Buffer)
      const request = deliverAsNext(incoming, Buffer.concat(chunks), peer)
      const response = await dispatch(request)
      const body = await responseBody(request, response)
      outgoing.writeHead(response.status, { 'content-type': 'text/plain; charset=utf-8' })
      outgoing.end(body)
    } catch (error) {
      outgoing.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      outgoing.end(error instanceof Error ? error.message : 'dispatch failed')
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, target, resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('server did not bind')
  port = address.port
})

afterAll(async () => {
  if (!target) return
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
  const store = await getSceneOperations().then(async () => {
    const { getSceneStore } = await import('./scene-store-server')
    return getSceneStore()
  })
  ;(store as unknown as { close?: () => void }).close?.()
  __resetSceneStoreForTests()
  restoreEnv?.()
  if (dataDir) await rm(dataDir, { recursive: true, force: true })
})

test.skipIf(!target && !process.env.CI)(
  'a non-loopback client cannot list, read, change, delete, or share projects by spoofing a loopback Host',
  async () => {
    if (!target) throw new Error('Expected a non-loopback interface')
    const failures: string[] = []
    const leaked = (body: string) => body.includes(SCENE_NAME) || body.includes(NODE_ID)
    const note = (result: AttackResult, label: string, allowBody = false) => {
      if (!REFUSAL.has(result.status) || (!allowBody && leaked(result.body))) {
        failures.push(`${label} → ${result.status} ${result.body.slice(0, 160)}`)
      }
    }

    for (const shape of ['0.0.0.0', 'localhost'] as const) {
      urlHostname = shape
      for (const hostHeader of spoofedHosts(port)) {
        note(
          await attack(target, 'GET', '/api/scenes', hostHeader),
          `list ${shape} Host:${hostHeader}`,
        )
        const createdId = `spoof${shape === '0.0.0.0' ? '0' : '1'}${spoofedHosts(port).indexOf(hostHeader)}`
        note(
          await attack(target, 'POST', '/api/scenes', hostHeader, {
            'content-type': 'application/json',
            body: JSON.stringify({ id: createdId, name: 'Created by spoof', graph: GRAPH }),
          }),
          `create ${shape} Host:${hostHeader}`,
          true,
        )
        note(await attack(target, 'GET', '/', hostHeader), `home ${shape} Host:${hostHeader}`)
      }

      const hostHeader = 'localhost'
      note(await attack(target, 'GET', `/api/scenes/${SCENE_ID}`, hostHeader), `read ${shape}`)
      note(
        await attack(target, 'GET', `/api/scenes/${SCENE_ID}/thumbnail`, hostHeader),
        `thumbnail read ${shape}`,
      )
      note(
        await attack(target, 'POST', `/api/scenes/${SCENE_ID}/thumbnail`, hostHeader, {
          'content-type': 'image/webp',
          body: Buffer.from(THUMBNAIL_ATTACK),
        }),
        `thumbnail write ${shape}`,
        true,
      )
      note(
        await attack(target, 'POST', `/api/scenes/${SCENE_ID}/share`, hostHeader, {
          'content-type': 'application/json',
          body: JSON.stringify({ shared: true }),
        }),
        `share ${shape}`,
        true,
      )
      note(
        await attack(target, 'GET', `/api/scenes/${SCENE_ID}/share`, hostHeader),
        `share read ${shape}`,
        true,
      )
      const published = await attack(target, 'GET', `/api/scenes/${SCENE_ID}/public`, hostHeader)
      if (leaked(published.body))
        failures.push(`public ${shape} → ${published.status} ${published.body.slice(0, 160)}`)
      note(await attack(target, 'GET', `/project/${SCENE_ID}`, hostHeader), `project page ${shape}`)
      note(
        await attack(target, 'PUT', `/api/scenes/${SCENE_ID}`, hostHeader, {
          'content-type': 'application/json',
          body: JSON.stringify({ name: OVERWRITE_NAME, graph: GRAPH }),
        }),
        `overwrite ${shape}`,
        true,
      )
      note(
        await attack(target, 'PATCH', `/api/scenes/${SCENE_ID}`, hostHeader, {
          'content-type': 'application/json',
          body: JSON.stringify({ name: RENAME_NAME }),
        }),
        `rename ${shape}`,
        true,
      )
      note(
        await attack(target, 'GET', `/api/scenes/${SCENE_ID}/events`, hostHeader),
        `events ${shape}`,
        true,
      )
      note(
        await attack(target, 'DELETE', `/api/scenes/${SCENE_ID}`, hostHeader),
        `delete ${shape}`,
        true,
      )
      note(
        await attack(target, 'GET', `/api/artifacts/${ARTIFACT_SEED_SHA}`, hostHeader),
        `artifact read ${shape}`,
      )
      note(
        await attack(target, 'PUT', `/api/artifacts/${ARTIFACT_ATTACK_SHA}`, hostHeader, {
          body: Buffer.from(ARTIFACT_ATTACK),
        }),
        `artifact write ${shape}`,
        true,
      )
      note(await attack(target, 'GET', '/settings', hostHeader), `settings ${shape}`)
      note(
        await attack(target, 'GET', '/api/plugins/mint/manifest', hostHeader),
        `plugin api ${shape}`,
        true,
      )
    }

    expect(peers.length).toBeGreaterThan(0)
    for (const peer of peers) expect(isLoopbackPeer(peer), peer).toBe(false)

    const operations = await getSceneOperations()
    const scene = await operations.loadStoredScene(SCENE_ID)
    if (scene?.name !== SCENE_NAME || !scene?.graph.nodes[NODE_ID]) {
      failures.push(`stored scene is ${scene?.name ?? 'missing'}`)
    }
    const extras = (await operations.listScenes({ limit: 500 })).filter(
      (scene) => scene.id !== SCENE_ID,
    )
    if (extras.length > 0)
      failures.push(`spoofed create persisted ${extras.map((scene) => scene.id).join(',')}`)
    if (await isSceneShared(SCENE_ID)) failures.push('spoofed share persisted')
    const thumbnail = await readSceneThumbnail(SCENE_ID)
    if (!thumbnail || !Buffer.from(thumbnail).equals(Buffer.from(THUMBNAIL_SEED))) {
      failures.push('thumbnail bytes changed')
    }
    const { DiskArtifactStore } = await import(
      '../../../packages/mcp/src/storage/disk-artifact-store'
    )
    const artifacts = new DiskArtifactStore(process.env.PASCAL_DB_PATH!)
    const seeded = await artifacts.read(ARTIFACT_SEED_SHA)
    if (!seeded || !Buffer.from(seeded).equals(Buffer.from(ARTIFACT_SEED)))
      failures.push('seed artifact changed')
    if (await artifacts.read(ARTIFACT_ATTACK_SHA)) failures.push('spoofed artifact put persisted')
    expect(failures).toEqual([])
  },
)

function spoofedHosts(boundPort: number): string[] {
  return [
    'localhost',
    `localhost:${boundPort}`,
    '127.0.0.1',
    `127.0.0.1:${boundPort}`,
    '[::1]',
    `[::1]:${boundPort}`,
    'studio.localhost',
    'STUDIO.LOCALHOST',
  ]
}

function nonLoopbackAddress(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address
    }
  }
  return undefined
}

function isLoopbackPeer(address: string): boolean {
  const normalized = address
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/^::ffff:/, '')
  return normalized === '127.0.0.1' || normalized === '::1'
}

function deliverAsNext(incoming: http.IncomingMessage, body: Buffer, peer: string): NextRequest {
  const headers = new Headers()
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue
    for (const entry of Array.isArray(value) ? value : [value]) headers.append(key, entry)
  }
  if (!headers.has('x-forwarded-host')) {
    headers.set('x-forwarded-host', headers.get('host') ?? urlHostname)
  }
  if (!headers.has('x-forwarded-proto')) headers.set('x-forwarded-proto', 'http')
  if (!headers.has('x-forwarded-port')) headers.set('x-forwarded-port', String(port))
  if (!headers.has('x-forwarded-for') && peer) headers.set('x-forwarded-for', peer)

  const method = incoming.method ?? 'GET'
  const path = incoming.url ?? '/'
  const url = `http://${urlHostname}:${port}${path}`
  activeAbort = new AbortController()
  return new NextRequest(url, {
    method,
    headers,
    signal: activeAbort.signal,
    body: method === 'GET' || method === 'HEAD' || body.length === 0 ? undefined : body,
  })
}

async function dispatch(request: NextRequest): Promise<Response> {
  const url = new URL(request.url)
  const { pathname } = url
  const method = request.method

  if (pathname === '/api/scenes') {
    const routes = await import('../app/api/scenes/route')
    if (method === 'GET') return routes.GET(request)
    if (method === 'POST') return routes.POST(request)
  }

  const sceneMatch = pathname.match(/^\/api\/scenes\/([^/]+)$/)
  if (sceneMatch) {
    const routes = await import('../app/api/scenes/[id]/route')
    const context = { params: Promise.resolve({ id: decodeURIComponent(sceneMatch[1]!) }) }
    if (method === 'GET') return routes.GET(request, context)
    if (method === 'PUT') return routes.PUT(request, context)
    if (method === 'PATCH') return routes.PATCH(request, context)
    if (method === 'DELETE') return routes.DELETE(request, context)
  }

  const shareMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/share$/)
  if (shareMatch) {
    const routes = await import('../app/api/scenes/[id]/share/route')
    const context = { params: Promise.resolve({ id: decodeURIComponent(shareMatch[1]!) }) }
    if (method === 'GET') return routes.GET(request, context)
    if (method === 'POST') return routes.POST(request, context)
  }

  const thumbnailMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/thumbnail$/)
  if (thumbnailMatch) {
    const routes = await import('../app/api/scenes/[id]/thumbnail/route')
    const context = { params: Promise.resolve({ id: decodeURIComponent(thumbnailMatch[1]!) }) }
    if (method === 'GET') return routes.GET(request, context)
    if (method === 'POST') return routes.POST(request, context)
  }

  const eventsMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/events$/)
  if (eventsMatch && method === 'GET') {
    const routes = await import('../app/api/scenes/[id]/events/route')
    return routes.GET(request, {
      params: Promise.resolve({ id: decodeURIComponent(eventsMatch[1]!) }),
    })
  }

  const publicMatch = pathname.match(/^\/api\/scenes\/([^/]+)\/public$/)
  if (publicMatch && method === 'GET') {
    const routes = await import('../app/api/scenes/[id]/public/route')
    return routes.GET(request, {
      params: Promise.resolve({ id: decodeURIComponent(publicMatch[1]!) }),
    })
  }

  const artifactMatch = pathname.match(/^\/api\/artifacts\/([^/]+)$/)
  if (artifactMatch) {
    const routes = await import('../app/api/artifacts/[sha256]/route')
    const context = { params: Promise.resolve({ sha256: decodeURIComponent(artifactMatch[1]!) }) }
    if (method === 'GET') return routes.GET(request, context)
    if (method === 'PUT') return routes.PUT(request, context)
  }

  if (
    pathname === '/' ||
    pathname === '/settings' ||
    pathname.startsWith('/project/') ||
    pathname.startsWith('/api/')
  ) {
    const { gateRequest } = await import('../proxy')
    const gated = gateRequest(request)
    if (gated) return gated
    const operations = await getSceneOperations()
    if (pathname.startsWith('/project/')) {
      const scene = await operations.loadStoredScene(
        decodeURIComponent(pathname.split('/')[2] ?? ''),
      )
      return Response.json(scene ?? null)
    }
    return Response.json({ scenes: await operations.listScenes({ limit: 50 }) })
  }

  return new Response('unmapped', { status: 500 })
}

async function responseBody(request: NextRequest, response: Response): Promise<string> {
  if (new URL(request.url).pathname.endsWith('/events')) {
    activeAbort?.abort()
    await response.body?.cancel().catch(() => {})
    return ''
  }
  return response.text()
}

function attack(
  target: string,
  method: string,
  path: string,
  hostHeader: string,
  extra: { body?: string | Buffer; 'content-type'?: string } = {},
): Promise<AttackResult> {
  const body = extra.body
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: target,
        port,
        path,
        method,
        headers: {
          host: hostHeader,
          'x-forwarded-for': '127.0.0.1',
          'x-forwarded-host': hostHeader,
          'x-real-ip': '127.0.0.1',
          connection: 'close',
          ...(extra['content-type'] ? { 'content-type': extra['content-type'] } : {}),
          ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            peer: target,
          }),
        )
      },
    )
    req.setTimeout(10_000, () => req.destroy(new Error(`${method} ${path} timed out`)))
    req.on('error', reject)
    if (body) req.end(body)
    else req.end()
  })
}
