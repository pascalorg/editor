import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSceneOperations } from '@pascal-app/mcp/operations'
import { DiskArtifactStore, SqliteSceneStore } from '@pascal-app/mcp/storage'
import type { SceneMeta, SceneWithGraph } from '@pascal-app/mcp/storage/types'
import { gateRequest } from '../proxy'
import {
  isArtifactShared,
  refreshSharedArtifactIndexes,
  setSceneShared,
  updateSharedSceneArtifacts,
} from './scene-sharing'

/**
 * The shared-artifact index must never grant more than the scene graph does now.
 * Scenes change outside the editor's routes (MCP writes the same database), and
 * index rebuilds can race with saves; in both cases a removed artifact has to stop
 * being anonymously readable as soon as its scene changes.
 */

const SCENE_ID = 'fresh-share'
const tempDir = mkdtempSync(join(tmpdir(), 'artifact-freshness-'))
const savedEnv = {
  PASCAL_DB_PATH: process.env.PASCAL_DB_PATH,
  PASCAL_DATA_DIR: process.env.PASCAL_DATA_DIR,
  PASCAL_ADMIN_PASSWORD: process.env.PASCAL_ADMIN_PASSWORD,
  PASCAL_SCENE_API_TOKEN: process.env.PASCAL_SCENE_API_TOKEN,
  PASCAL_AUTH: process.env.PASCAL_AUTH,
  PASCAL_SCENE_API_RATE_LIMIT: process.env.PASCAL_SCENE_API_RATE_LIMIT,
}

function artifact(label: string): { bytes: Uint8Array; hash: string } {
  const bytes = new TextEncoder().encode(`artifact:${label}`)
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex') }
}

const KEPT = artifact('kept')
const REMOVED = artifact('removed')

class GatedSceneStore extends SqliteSceneStore {
  graphLoads = 0
  /** When set, `load` reads the scene and then waits for this before returning it. */
  loadGate: Promise<void> | null = null
  onLoadPaused: (() => void) | null = null

  override async load(id: string): Promise<SceneWithGraph | null> {
    const scene = await super.load(id)
    this.graphLoads++
    if (this.loadGate) {
      this.onLoadPaused?.()
      await this.loadGate
    }
    return scene
  }
}

let store: GatedSceneStore
let GET: typeof import('../app/api/artifacts/[sha256]/route')['GET']
let ipCounter = 0

function graphReferencing(...hashes: string[]) {
  return {
    nodes: Object.fromEntries(
      hashes.map((hash, i) => [`n${i}`, { id: `n${i}`, type: 'qa:script', artifact: hash }]),
    ),
    rootNodeIds: hashes.map((_, i) => `n${i}`),
  } as never
}

async function saveScene(...hashes: string[]): Promise<SceneMeta> {
  const existing = await store.getSceneVersion(SCENE_ID)
  return store.save({
    id: SCENE_ID,
    name: 'Shared scene',
    projectId: null,
    graph: graphReferencing(...hashes),
    expectedVersion: existing?.version ?? 0,
  })
}

async function anonymousArtifactGet(
  sha256: string,
  ip = `198.51.100.${++ipCounter % 250}`,
): Promise<Response> {
  const request = new Request(`https://editor.example/api/artifacts/${sha256}`, {
    headers: { host: 'editor.example', 'x-forwarded-for': ip },
  })
  return gateRequest(request) ?? GET(request, { params: Promise.resolve({ sha256 }) })
}

function storedIndex(): { version: number; hashes: string[] } {
  const file = join(dirname(process.env.PASCAL_DB_PATH as string), 'shared-artifacts', SCENE_ID)
  return JSON.parse(readFileSync(file, 'utf8'))
}

beforeAll(async () => {
  process.env.PASCAL_DB_PATH = join(tempDir, 'pascal.db')
  delete process.env.PASCAL_DATA_DIR
  delete process.env.PASCAL_AUTH
  delete process.env.PASCAL_SCENE_API_RATE_LIMIT
  process.env.PASCAL_ADMIN_PASSWORD = 'placeholder-admin-password'
  process.env.PASCAL_SCENE_API_TOKEN = 'placeholder-scene-token'

  const storeServer = await import('./scene-store-server')
  storeServer.__resetSceneStoreForTests()
  store = new GatedSceneStore({ env: process.env })
  storeServer.__setSceneStoreForTests(store, createSceneOperations({ store }))

  const artifacts = new DiskArtifactStore(process.env.PASCAL_DB_PATH)
  await artifacts.put(KEPT.hash, KEPT.bytes)
  await artifacts.put(REMOVED.hash, REMOVED.bytes)

  GET = (await import('../app/api/artifacts/[sha256]/route')).GET
})

beforeEach(async () => {
  store.loadGate = null
  store.onLoadPaused = null
  await setSceneShared(SCENE_ID, false)
  if (await store.getSceneVersion(SCENE_ID)) await store.delete(SCENE_ID)
  await saveScene(KEPT.hash, REMOVED.hash)
  await setSceneShared(SCENE_ID, true)
  store.graphLoads = 0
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

test('a shared artifact is served anonymously from the index without loading the scene graph', async () => {
  const response = await anonymousArtifactGet(REMOVED.hash)

  expect(response.status).toBe(200)
  expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(REMOVED.bytes))).toBe(true)
  expect(store.graphLoads).toBe(0)
})

test('an artifact removed by a save outside the editor routes stops being readable at once', async () => {
  expect((await anonymousArtifactGet(REMOVED.hash)).status).toBe(200)

  // MCP saves straight to the store: no route updates the index.
  await saveScene(KEPT.hash)

  expect((await anonymousArtifactGet(REMOVED.hash)).status).toBe(401)
  expect(await isArtifactShared(REMOVED.hash)).toBe(false)
  // The artifact the scene still references stays readable once the index catches up.
  expect((await anonymousArtifactGet(KEPT.hash)).status).toBe(200)
  expect(storedIndex().hashes).toEqual([KEPT.hash])
})

test('artifacts of a scene deleted outside the editor routes stop being readable at once', async () => {
  expect((await anonymousArtifactGet(KEPT.hash)).status).toBe(200)

  await store.delete(SCENE_ID)

  expect((await anonymousArtifactGet(KEPT.hash)).status).toBe(401)
  expect((await anonymousArtifactGet(REMOVED.hash)).status).toBe(401)
})

test('an index write for an older scene version is refused', async () => {
  const stale = await store.getSceneVersion(SCENE_ID)
  const current = await saveScene(KEPT.hash)
  await updateSharedSceneArtifacts(SCENE_ID, current, graphReferencing(KEPT.hash))

  await updateSharedSceneArtifacts(
    SCENE_ID,
    stale as NonNullable<typeof stale>,
    graphReferencing(KEPT.hash, REMOVED.hash),
  )

  expect(storedIndex()).toMatchObject({ version: current.version, hashes: [KEPT.hash] })
  expect(await isArtifactShared(REMOVED.hash)).toBe(false)
  expect(await isArtifactShared(KEPT.hash)).toBe(true)
})

test('a slow rebuild cannot overwrite a newer index and re-grant a removed artifact', async () => {
  // A save outside the routes leaves the index stale; the scene still references both.
  await saveScene(KEPT.hash, REMOVED.hash)

  let release!: () => void
  store.loadGate = new Promise<void>((resolve) => {
    release = resolve
  })
  const paused = new Promise<void>((resolve) => {
    store.onLoadPaused = resolve
  })
  const refresh = refreshSharedArtifactIndexes()
  await Promise.race([paused, refresh])
  store.loadGate = null
  expect(store.graphLoads, 'the stale index must be rebuilt from the scene graph').toBe(1)

  // While the rebuild holds the older graph, an editor save removes the artifact.
  const newer = await saveScene(KEPT.hash)
  await updateSharedSceneArtifacts(SCENE_ID, newer, graphReferencing(KEPT.hash))

  release()
  await refresh

  expect(storedIndex()).toMatchObject({ version: newer.version, hashes: [KEPT.hash] })
  expect(await isArtifactShared(REMOVED.hash)).toBe(false)
  expect((await anonymousArtifactGet(REMOVED.hash)).status).toBe(401)
  expect((await anonymousArtifactGet(KEPT.hash)).status).toBe(200)
})

test('a burst of shared reads after an outside save joins one rebuild instead of spending the budget', async () => {
  await saveScene(KEPT.hash)
  process.env.PASCAL_SCENE_API_RATE_LIMIT = '1'
  try {
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => anonymousArtifactGet(KEPT.hash, '192.0.2.40')),
    )
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200])
    expect(store.graphLoads).toBe(1)
  } finally {
    delete process.env.PASCAL_SCENE_API_RATE_LIMIT
  }
})
