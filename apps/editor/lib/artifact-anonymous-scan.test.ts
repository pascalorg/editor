import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSceneOperations } from '../../../packages/mcp/src/operations/scene-operations'
import { DiskArtifactStore } from '../../../packages/mcp/src/storage/disk-artifact-store'
import { SqliteSceneStore } from '../../../packages/mcp/src/storage/sqlite-scene-store'
import type { SceneWithGraph } from '../../../packages/mcp/src/storage/types'
import { gateRequest } from '../proxy'
import { setSceneShared, sharedSceneIds } from './scene-sharing'

/**
 * Anonymous GET /api/artifacts/<64 hex> must not materialize every shared
 * project graph before it refuses. The route is reachable without a session
 * (the proxy leaves /api/artifacts to the scene API guard). A refusal that
 * still parses every shared graph is the availability bug: each request costs
 * the size of the shared corpus, and the artifact read skips the rate limit.
 *
 * The counter delegates to the real SQLite load, which parses graph_json.
 * It only records work the request path performs.
 */

const GRAPH_PAD_BYTES = 256 * 1024
const SHARED_SCENE_IDS = ['share-a', 'share-b', 'share-c'] as const
const PRIVATE_ARTIFACT = new TextEncoder().encode('unshared-artifact-bytes')
const PRIVATE_HASH = createHash('sha256').update(PRIVATE_ARTIFACT).digest('hex')

const tempDir = mkdtempSync(join(tmpdir(), 'artifact-scan-'))
const savedEnv = {
  PASCAL_DB_PATH: process.env.PASCAL_DB_PATH,
  PASCAL_DATA_DIR: process.env.PASCAL_DATA_DIR,
  PASCAL_ADMIN_PASSWORD: process.env.PASCAL_ADMIN_PASSWORD,
  PASCAL_SCENE_API_TOKEN: process.env.PASCAL_SCENE_API_TOKEN,
  PASCAL_AUTH: process.env.PASCAL_AUTH,
  PASCAL_SCENE_API_RATE_LIMIT: process.env.PASCAL_SCENE_API_RATE_LIMIT,
}

class CountingSceneStore extends SqliteSceneStore {
  graphBytesRead = 0

  override async load(id: string): Promise<SceneWithGraph | null> {
    const scene = await super.load(id)
    if (scene) this.graphBytesRead += Buffer.byteLength(JSON.stringify(scene.graph), 'utf8')
    return scene
  }

  resetCounts(): void {
    this.graphBytesRead = 0
  }
}

let store: CountingSceneStore
let GET: typeof import('../app/api/artifacts/[sha256]/route')['GET']

beforeAll(async () => {
  process.env.PASCAL_DB_PATH = join(tempDir, 'pascal.db')
  delete process.env.PASCAL_DATA_DIR
  delete process.env.PASCAL_AUTH
  delete process.env.PASCAL_SCENE_API_RATE_LIMIT

  const storeServer = await import('./scene-store-server')
  storeServer.__resetSceneStoreForTests()

  store = new CountingSceneStore({ env: process.env })
  storeServer.__setSceneStoreForTests(store, createSceneOperations({ store }))

  for (const id of SHARED_SCENE_IDS) {
    await store.save({
      id,
      name: `Shared ${id}`,
      projectId: null,
      graph: {
        nodes: {
          n1: { id: 'n1', type: 'qa:box', payload: `${id}:${'x'.repeat(GRAPH_PAD_BYTES)}` },
        },
        rootNodeIds: ['n1'],
      } as never,
    })
    await setSceneShared(id, true)
  }
  await new DiskArtifactStore(process.env.PASCAL_DB_PATH).put(PRIVATE_HASH, PRIVATE_ARTIFACT)

  GET = (await import('../app/api/artifacts/[sha256]/route')).GET
})

afterAll(async () => {
  store?.close()
  const storeServer = await import('./scene-store-server')
  storeServer.__resetSceneStoreForTests()
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(tempDir, { recursive: true, force: true })
})

function applyAuth(mode: 'password-and-token' | 'password' | 'token' | 'unconfigured'): void {
  delete process.env.PASCAL_AUTH
  if (mode === 'password-and-token' || mode === 'password') {
    process.env.PASCAL_ADMIN_PASSWORD = 'placeholder-admin-password'
  } else {
    delete process.env.PASCAL_ADMIN_PASSWORD
  }
  if (mode === 'password-and-token' || mode === 'token') {
    process.env.PASCAL_SCENE_API_TOKEN = 'placeholder-scene-token'
  } else {
    delete process.env.PASCAL_SCENE_API_TOKEN
  }
}

async function anonymousArtifactGet(sha256: string, ip: string): Promise<Response> {
  const request = new Request(`https://editor.example/api/artifacts/${sha256}`, {
    headers: { host: 'editor.example', 'x-forwarded-for': ip },
  })
  return gateRequest(request) ?? GET(request, { params: Promise.resolve({ sha256 }) })
}

async function expectRefusedWithoutSharedGraphReads(response: Response): Promise<void> {
  expect((await sharedSceneIds()).length).toBe(SHARED_SCENE_IDS.length)
  expect(response.status).toBeGreaterThanOrEqual(400)
  const body = Buffer.from(await response.arrayBuffer())
  expect(Buffer.compare(body, Buffer.from(PRIVATE_ARTIFACT))).not.toBe(0)
  expect(
    store.graphBytesRead,
    `anonymous GET refused with HTTP ${response.status} after materializing shared scene graphs`,
  ).toBe(0)
}

test('an anonymous artifact read with a password and a scene token refuses before loading shared graphs', async () => {
  applyAuth('password-and-token')
  delete process.env.PASCAL_SCENE_API_RATE_LIMIT
  store.resetCounts()

  const response = await anonymousArtifactGet(PRIVATE_HASH, '203.0.113.10')

  await expectRefusedWithoutSharedGraphReads(response)
})

test('an anonymous artifact read with only an admin password refuses before loading shared graphs', async () => {
  applyAuth('password')
  delete process.env.PASCAL_SCENE_API_RATE_LIMIT
  store.resetCounts()

  const response = await anonymousArtifactGet(PRIVATE_HASH, '203.0.113.11')

  await expectRefusedWithoutSharedGraphReads(response)
})

test('an anonymous artifact read with only a scene token refuses before loading shared graphs', async () => {
  applyAuth('token')
  delete process.env.PASCAL_SCENE_API_RATE_LIMIT
  store.resetCounts()

  const response = await anonymousArtifactGet(PRIVATE_HASH, '203.0.113.12')

  await expectRefusedWithoutSharedGraphReads(response)
})

test('an anonymous artifact read on an unconfigured network host refuses before loading shared graphs', async () => {
  applyAuth('unconfigured')
  delete process.env.PASCAL_SCENE_API_RATE_LIMIT
  store.resetCounts()

  const response = await anonymousArtifactGet(PRIVATE_HASH, '203.0.113.13')

  await expectRefusedWithoutSharedGraphReads(response)
})

test('a burst of anonymous artifact reads does not scan every shared graph outside the rate limit', async () => {
  applyAuth('password-and-token')
  process.env.PASCAL_SCENE_API_RATE_LIMIT = '1'
  store.resetCounts()

  const responses = await Promise.all(
    ['203.0.113.20', '203.0.113.21', '203.0.113.22', '203.0.113.23'].map((ip) =>
      anonymousArtifactGet(PRIVATE_HASH, ip),
    ),
  )

  expect((await sharedSceneIds()).length).toBe(SHARED_SCENE_IDS.length)
  expect(
    store.graphBytesRead,
    `parallel anonymous GETs refused with HTTP ${responses.map((response) => response.status).join(',')} after materializing shared scene graphs`,
  ).toBe(0)
  for (const response of responses) {
    expect(response.status).toBeGreaterThanOrEqual(400)
    const body = Buffer.from(await response.arrayBuffer())
    expect(Buffer.compare(body, Buffer.from(PRIVATE_ARTIFACT))).not.toBe(0)
  }
})

test('repeated anonymous artifact reads from one client do not keep scanning shared graphs', async () => {
  applyAuth('password-and-token')
  process.env.PASCAL_SCENE_API_RATE_LIMIT = '1'
  store.resetCounts()

  const responses = []
  for (let attempt = 0; attempt < 4; attempt++) {
    responses.push(await anonymousArtifactGet(PRIVATE_HASH, '203.0.113.30'))
  }

  expect((await sharedSceneIds()).length).toBe(SHARED_SCENE_IDS.length)
  expect(
    store.graphBytesRead,
    `repeated anonymous GETs from one client refused with HTTP ${responses.map((response) => response.status).join(',')} after materializing shared scene graphs`,
  ).toBe(0)
  for (const response of responses) {
    expect(response.status).toBeGreaterThanOrEqual(400)
    const body = Buffer.from(await response.arrayBuffer())
    expect(Buffer.compare(body, Buffer.from(PRIVATE_ARTIFACT))).not.toBe(0)
  }
})
