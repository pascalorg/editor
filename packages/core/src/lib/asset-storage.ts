import { del, get, keys, set } from 'idb-keyval'
import { isSchemeRelativeUrl } from '../schema/asset-url'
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
 * Load a file from IndexedDB and return an object URL
 * If the URL is not a custom protocol URL, return it as is
 */
export async function loadAssetUrl(url: string): Promise<string | null> {
  if (!url) return null
  if (isSchemeRelativeUrl(url)) return null

  // If it's already a blob or http URL, return as is
  if (url.startsWith('blob:') || url.startsWith('http')) {
    return url
  }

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

  // Legacy data URLs are returned as is
  return url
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
  revokeCachedObjectUrl(id)
  try {
    await del(`${ASSET_PREFIX}${id}`)
    return true
  } catch (error) {
    console.error('Failed to delete asset:', error)
    return false
  }
}

/** Every `asset://` id currently stored in IndexedDB. */
export async function listLocalAssetUrls(): Promise<string[]> {
  try {
    const allKeys = await keys()
    const urls: string[] = []
    for (const key of allKeys) {
      if (typeof key === 'string' && key.startsWith(ASSET_PREFIX)) {
        urls.push(`asset://${key.slice(ASSET_PREFIX.length)}`)
      }
    }
    return urls
  } catch (error) {
    console.error('Failed to list local assets:', error)
    return []
  }
}

/**
 * Explicit garbage collection: delete every local asset URL not in
 * `keepUrls`.
 *
 * `keepUrls` MUST be the union of asset references across **every persisted
 * graph** the origin can still open (current scene, localStorage scene,
 * server scenes). A keep-set built from only the active graph will corrupt
 * other projects that share an `asset://` handle after duplication (#733).
 */
export async function sweepLocalAssetsExcept(keepUrls: Iterable<string>): Promise<number> {
  const keep = new Set<string>()
  for (const url of keepUrls) {
    if (typeof url === 'string' && url.startsWith('asset://')) keep.add(url)
  }

  let removed = 0
  try {
    for (const url of await listLocalAssetUrls()) {
      if (keep.has(url)) continue
      if (await deleteAsset(url)) removed += 1
    }
  } catch (error) {
    console.error('Failed to sweep local assets:', error)
  }
  return removed
}
