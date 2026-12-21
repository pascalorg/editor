import { del, delMany, get, keys, set } from 'idb-keyval'
import { AssetUrl, isSchemeRelativeUrl } from '../schema/asset-url'
import { ARTIFACT_URL_PREFIX, resolveArtifactUrl } from './artifact-store'
import { randomId } from './random-id'

export const ASSET_PREFIX = 'asset_data:'

// Cache for active object URLs to prevent leaks and flickering
const urlCache = new Map<string, string>()

function assetIdFromUrl(url: string): string | null {
  if (!url.startsWith('asset://')) return null
  return url.replace('asset://', '') || null
}

function revokeCachedObjectUrl(id: string) {
  const objectUrl = urlCache.get(id)
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl)
    urlCache.delete(id)
  }
}

/**
 * Stored shape for assets. Raw bytes go through the portable structured-clone
 * path, which every IndexedDB implementation supports; File/Blob records do
 * not (WebKit has rejected them). The content type is kept so the object URL
 * served later still carries the original MIME type.
 */
export interface StoredAssetRecord {
  assetVersion: 1
  bytes: ArrayBuffer
  type: string
}

function isStoredAssetRecord(value: unknown): value is StoredAssetRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as StoredAssetRecord).assetVersion === 1 &&
    (value as StoredAssetRecord).bytes instanceof ArrayBuffer &&
    typeof (value as StoredAssetRecord).type === 'string'
  )
}

/**
 * Turn whatever is in IndexedDB back into a Blob. Records written before the
 * byte format existed are plain File/Blob objects and stay readable.
 */
function toBlob(value: unknown): Blob | null {
  if (value instanceof Blob) return value
  if (isStoredAssetRecord(value)) return new Blob([value.bytes], { type: value.type })
  return null
}

/**
 * Save a file to IndexedDB and return a custom protocol URL
 */
export async function saveAsset(file: File): Promise<string> {
  const id = randomId()
  const record: StoredAssetRecord = {
    assetVersion: 1,
    bytes: await file.arrayBuffer(),
    type: file.type,
  }
  await set(`${ASSET_PREFIX}${id}`, record)
  return `asset://${id}`
}

/**
 * Load a file from IndexedDB and return an object URL.
 * Any other URL is returned as is when `AssetUrl` accepts it (or it is a
 * legacy data URL), and refused otherwise: callers hand the result straight to
 * the browser or `fetch`.
 */
export async function loadAssetUrl(url: string): Promise<string | null> {
  if (!url) return null
  if (isSchemeRelativeUrl(url)) return null

  if (url.startsWith('blob:')) return url

  if (url.startsWith(ARTIFACT_URL_PREFIX)) return resolveArtifactUrl(url)

  // Handle our custom asset protocol
  if (url.startsWith('asset://')) {
    const id = url.replace('asset://', '')

    // Check cache first
    if (urlCache.has(id)) {
      return urlCache.get(id)!
    }

    try {
      const stored = await get<unknown>(`${ASSET_PREFIX}${id}`)
      if (!stored) {
        console.warn(`Asset not found: ${id}`)
        return null
      }
      const blob = toBlob(stored)
      if (!blob) {
        console.warn(`Asset ${id} has an unreadable record`)
        return null
      }
      const objectUrl = URL.createObjectURL(blob)
      urlCache.set(id, objectUrl)
      return objectUrl
    } catch (error) {
      console.error('Failed to load asset:', error)
      return null
    }
  }

  if (url.startsWith('data:')) return url
  return AssetUrl.safeParse(url).success ? url : null
}

/**
 * Delete a locally stored `asset://` file from IndexedDB and drop any cached
 * object URL. No-op for non-asset URLs.
 *
 * Callers must only invoke this when no *persisted* scene still references
 * the URL — IndexedDB is origin-global and not scoped by project (#733).
 */
export async function deleteAsset(url: string): Promise<boolean> {
  const id = assetIdFromUrl(url)
  if (!id) return false
  try {
    await del(`${ASSET_PREFIX}${id}`)
    revokeCachedObjectUrl(id)
    return true
  } catch (error) {
    console.error('Failed to delete asset:', error)
    return false
  }
}

/** Every `asset://` id currently stored in IndexedDB. */
export async function listLocalAssetUrls(): Promise<string[]> {
  const urls: string[] = []
  for (const key of await keys()) {
    if (typeof key === 'string' && key.startsWith(ASSET_PREFIX) && key.length > ASSET_PREFIX.length)
      urls.push(`asset://${key.slice(ASSET_PREFIX.length)}`)
  }
  return urls
}

/**
 * Permanently remove unreferenced local assets in one transaction. The caller
 * must exclude concurrent writes and keep references from all projects,
 * drafts and history on this origin. Snapshot candidates before inventory.
 */
export async function sweepLocalAssetsExcept(
  keep: ReadonlySet<string>,
  candidates: readonly string[],
): Promise<number> {
  const ids = new Set<string>()
  for (const url of candidates) {
    const id = assetIdFromUrl(url)
    if (id && !keep.has(url)) ids.add(id)
  }
  if (ids.size === 0) return 0
  await delMany([...ids].map((id) => `${ASSET_PREFIX}${id}`))
  for (const id of ids) revokeCachedObjectUrl(id)
  return ids.size
}
