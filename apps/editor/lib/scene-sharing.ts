import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDefaultDatabasePath, type SceneVersionStamp } from '@pascal-app/mcp/storage'
import { getSceneStore } from './scene-store-server'

const SCENE_ID = /^[A-Za-z0-9_-]{1,64}$/
const ARTIFACT_HASH = /^[0-9a-f]{64}$/
const ARTIFACT_REFERENCE = /[0-9a-f]{64}/g

type ArtifactIndex = SceneVersionStamp & { fileKey: string; hashes: Set<string> }

const artifactIndexCache = new Map<string, ArtifactIndex>()
const artifactIndexWrites = new Map<string, Promise<void>>()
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
    try {
      await indexSceneArtifacts(id)
    } catch (error) {
      await rm(file, { force: true })
      throw error
    }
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

/**
 * Re-indexes a shared scene after a save. It indexes the committed scene as `load` returns
 * it, not the request graph, and leaves out its quarantine: a request may carry anything there,
 * and the index must not grant an artifact the public graph does not reference. The
 * save has already committed, so a failure here is logged rather than failing the request;
 * the stale stamp keeps reads closed and the next miss rebuilds the index.
 */
export async function updateSharedSceneArtifacts(id: string): Promise<void> {
  try {
    if (await isSceneShared(id)) await indexSceneArtifacts(id)
  } catch (error) {
    console.error(`[scene-sharing] failed to index shared artifacts for scene ${id}`, error)
  }
}

/**
 * Answers from the per-scene artifact index and the scene's version stamp; it never loads
 * a scene graph, so an anonymous caller cannot make it cost the size of the shared corpus.
 * An index built from an older version of the scene grants nothing: scenes also change
 * outside this process (MCP writes the same database).
 */
export async function isArtifactShared(sha256: string): Promise<boolean> {
  if (!ARTIFACT_HASH.test(sha256)) return false
  for (const id of await sharedSceneIds()) {
    const index = await readArtifactIndex(id)
    if (!index?.hashes.has(sha256)) continue
    if (sameStamp(index, await currentSceneStamp(id))) return true
  }
  return false
}

/**
 * Rebuilds indexes that are missing or built from an older version of their scene.
 * Concurrent callers share one rebuild, and a current index is left alone, so request
 * volume does not multiply graph loads.
 */
export function refreshSharedArtifactIndexes(): Promise<void> {
  artifactIndexRefresh ??= (async () => {
    try {
      for (const id of await sharedSceneIds()) {
        try {
          const index = await readArtifactIndex(id)
          if (index && sameStamp(index, await currentSceneStamp(id))) continue
          await indexSceneArtifacts(id)
        } catch (error) {
          console.error(`[scene-sharing] failed to rebuild shared artifacts for scene ${id}`, error)
        }
      }
    } finally {
      artifactIndexRefresh = null
    }
  })()
  return artifactIndexRefresh
}

/** The rebuild already running, if any, so a miss can wait for it instead of starting another. */
export function pendingSharedArtifactRefresh(): Promise<void> | null {
  return artifactIndexRefresh
}

async function currentSceneStamp(id: string): Promise<SceneVersionStamp | null> {
  const store = await getSceneStore()
  if (store.getSceneVersion) return store.getSceneVersion(id)
  // A store without a graph-free version lookup pays one load, for one scene, per hit.
  const scene = await store.load(id)
  return scene && { version: scene.version, updatedAt: scene.updatedAt }
}

function sameStamp(a: SceneVersionStamp | null, b: SceneVersionStamp | null): boolean {
  return !!a && !!b && a.version === b.version && a.updatedAt === b.updatedAt
}

async function indexSceneArtifacts(id: string): Promise<void> {
  const scene = await (await getSceneStore()).load(id)
  if (scene) {
    // Records held in quarantine are kept for repair and never drawn: they grant nothing.
    await writeArtifactIndex(
      id,
      { version: scene.version, updatedAt: scene.updatedAt },
      { ...scene.graph, quarantine: undefined },
    )
  } else {
    await withArtifactIndexLock(id, async () => {
      if (await currentSceneStamp(id)) return
      await rm(artifactIndexFile(id), { force: true })
      artifactIndexCache.delete(id)
    })
  }
}

function withArtifactIndexLock(id: string, write: () => Promise<void>): Promise<void> {
  const next = (artifactIndexWrites.get(id) ?? Promise.resolve()).then(write)
  const settled = next.catch(() => {})
  artifactIndexWrites.set(id, settled)
  void settled.then(() => {
    if (artifactIndexWrites.get(id) === settled) artifactIndexWrites.delete(id)
  })
  return next
}

/**
 * Compare-and-set against the store: the index is replaced only while `stamp` is still the
 * scene's current version, so a slow rebuild of an older graph cannot overwrite a newer index.
 */
function writeArtifactIndex(id: string, stamp: SceneVersionStamp, graph: unknown): Promise<void> {
  const file = artifactIndexFile(id)
  const hashes = [...new Set(JSON.stringify(graph ?? null).match(ARTIFACT_REFERENCE) ?? [])]
  return withArtifactIndexLock(id, async () => {
    if (!sameStamp(stamp, await currentSceneStamp(id))) return
    await mkdir(dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(
        temp,
        JSON.stringify({ version: stamp.version, updatedAt: stamp.updatedAt, hashes }),
      )
      await rename(temp, file)
    } finally {
      await rm(temp, { force: true })
    }
    artifactIndexCache.delete(id)
  })
}

async function readArtifactIndex(id: string): Promise<ArtifactIndex | null> {
  const file = artifactIndexFile(id)
  let fileKey: string
  try {
    const info = await stat(file)
    fileKey = `${info.ino}:${info.mtimeMs}:${info.size}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const cached = artifactIndexCache.get(id)
  if (cached && cached.fileKey === fileKey) return cached
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const { version, updatedAt, hashes } = parsed as Record<string, unknown>
  if (typeof version !== 'number' || typeof updatedAt !== 'string' || !Array.isArray(hashes)) {
    return null
  }
  const index = {
    fileKey,
    version,
    updatedAt,
    hashes: new Set(hashes.filter((hash): hash is string => typeof hash === 'string')),
  }
  artifactIndexCache.set(id, index)
  return index
}
