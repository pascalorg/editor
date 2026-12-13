import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDefaultDatabasePath } from '@pascal-app/mcp/storage'
import { getSceneStore } from './scene-store-server'

const SCENE_ID = /^[A-Za-z0-9_-]{1,64}$/
const ARTIFACT_HASH = /^[0-9a-f]{64}$/
const ARTIFACT_REFERENCE = /[0-9a-f]{64}/g
// Scenes can change outside this process (MCP writes the same database), so an index
// older than this is rebuilt from the graph — at most once per interval, never per request.
const ARTIFACT_INDEX_MAX_AGE_MS = 30_000

type ArtifactIndex = { mtimeMs: number; hashes: Set<string> }

const artifactIndexCache = new Map<string, ArtifactIndex>()
let artifactIndexRefresh: Promise<void> | null = null

function sharesDirectory(): string {
  return join(dirname(resolveDefaultDatabasePath()), 'shares')
}

function artifactIndexDirectory(): string {
  return join(dirname(resolveDefaultDatabasePath()), 'shared-artifacts')
}

export function shareFile(id: string): string {
  if (!SCENE_ID.test(id)) throw new Error('Invalid scene id')
  return join(sharesDirectory(), id)
}

function artifactIndexFile(id: string): string {
  if (!SCENE_ID.test(id)) throw new Error('Invalid scene id')
  return join(artifactIndexDirectory(), id)
}

export async function isSceneShared(id: string): Promise<boolean> {
  if (!SCENE_ID.test(id)) return false
  try {
    return (await stat(shareFile(id))).isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function setSceneShared(id: string, shared: boolean): Promise<void> {
  const file = shareFile(id)
  if (shared) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '')
    await indexSceneArtifacts(id)
  } else {
    await rm(file, { force: true })
    await rm(artifactIndexFile(id), { force: true })
    artifactIndexCache.delete(id)
  }
}

export function deleteSceneShare(id: string): Promise<void> {
  return setSceneShared(id, false)
}

export async function sharedSceneIds(): Promise<string[]> {
  try {
    const entries = await readdir(sharesDirectory(), { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && SCENE_ID.test(entry.name))
      .map((entry) => entry.name)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** Records which artifacts a shared scene references, from a graph the caller already holds. */
export async function updateSharedSceneArtifacts(id: string, graph: unknown): Promise<void> {
  if (!(await isSceneShared(id))) return
  await writeArtifactIndex(id, graph)
}

/**
 * Answers from the per-scene artifact index only; it never loads a scene graph, so an
 * anonymous caller cannot make it cost the size of the shared corpus.
 */
export async function isArtifactShared(sha256: string): Promise<boolean> {
  if (!ARTIFACT_HASH.test(sha256)) return false
  for (const id of await sharedSceneIds()) {
    if ((await readArtifactIndex(id))?.hashes.has(sha256)) return true
  }
  return false
}

/**
 * Rebuilds indexes that are missing or older than `ARTIFACT_INDEX_MAX_AGE_MS`. Concurrent
 * callers share one rebuild, and a fresh index is left alone, so request volume does not
 * multiply graph loads.
 */
export function refreshSharedArtifactIndexes(): Promise<void> {
  artifactIndexRefresh ??= (async () => {
    try {
      const now = Date.now()
      for (const id of await sharedSceneIds()) {
        const index = await readArtifactIndex(id)
        if (index && now - index.mtimeMs < ARTIFACT_INDEX_MAX_AGE_MS) continue
        await indexSceneArtifacts(id)
      }
    } finally {
      artifactIndexRefresh = null
    }
  })()
  return artifactIndexRefresh
}

async function indexSceneArtifacts(id: string): Promise<void> {
  const scene = await (await getSceneStore()).load(id)
  await writeArtifactIndex(id, scene?.graph ?? null)
}

async function writeArtifactIndex(id: string, graph: unknown): Promise<void> {
  const file = artifactIndexFile(id)
  const hashes = [...new Set(JSON.stringify(graph ?? null).match(ARTIFACT_REFERENCE) ?? [])]
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(hashes))
  artifactIndexCache.delete(id)
}

async function readArtifactIndex(id: string): Promise<ArtifactIndex | null> {
  const file = artifactIndexFile(id)
  let mtimeMs: number
  try {
    mtimeMs = (await stat(file)).mtimeMs
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const cached = artifactIndexCache.get(id)
  if (cached && cached.mtimeMs === mtimeMs) return cached
  let hashes: unknown
  try {
    hashes = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
  if (!Array.isArray(hashes)) return null
  const index = {
    mtimeMs,
    hashes: new Set(hashes.filter((hash): hash is string => typeof hash === 'string')),
  }
  artifactIndexCache.set(id, index)
  return index
}
