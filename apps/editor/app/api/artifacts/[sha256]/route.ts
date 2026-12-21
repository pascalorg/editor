import { DiskArtifactStore, resolveDefaultDatabasePath } from '@pascal-app/mcp/storage'
import {
  guardSceneApiRequest,
  sceneApiJson,
  sceneApiPreflight,
  validateRateLimit,
  withSceneApiHeaders,
} from '@/lib/scene-api-security'
import {
  isArtifactShared,
  pendingSharedArtifactRefresh,
  refreshSharedArtifactIndexes,
} from '@/lib/scene-sharing'

export const dynamic = 'force-dynamic'

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

export async function GET(request: Request, { params }: { params: Promise<{ sha256: string }> }) {
  // A scene loads one artifact per scripted object; immutable reads stay outside the request budget.
  const guard = guardSceneApiRequest(request, { skipRateLimit: true })
  const { sha256 } = await params
  if (guard) {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return guard
    let shared = await isArtifactShared(sha256)
    const pendingRefresh = pendingSharedArtifactRefresh()
    if (!shared && pendingRefresh) {
      // Joining a rebuild someone already paid for costs no graph loads, so it costs no budget.
      await pendingRefresh
      shared = await isArtifactShared(sha256)
    }
    if (!shared) {
      // Only anonymous misses spend the budget: shared embeds hit the index and stay unlimited.
      const rateError = validateRateLimit(request)
      if (rateError) return rateError
      await refreshSharedArtifactIndexes()
      if (!(await isArtifactShared(sha256))) return guard
    }
  }
  if (!/^[0-9a-f]{64}$/.test(sha256))
    return sceneApiJson(request, { error: 'invalid_hash' }, { status: 400 })
  const bytes = await new DiskArtifactStore(resolveDefaultDatabasePath()).read(sha256)
  if (!bytes) return sceneApiJson(request, { error: 'not_found' }, { status: 404 })
  const glb = new TextDecoder().decode(bytes.subarray(0, 4)) === 'glTF'
  return withSceneApiHeaders(
    request,
    new Response(bytes as BodyInit, {
      headers: {
        'Content-Type': glb ? 'model/gltf-binary' : 'text/plain; charset=utf-8',
        'Cache-Control': 'private, max-age=31536000, immutable',
      },
    }),
  )
}

export async function PUT(request: Request, { params }: { params: Promise<{ sha256: string }> }) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const { sha256 } = await params
  if (!/^[0-9a-f]{64}$/.test(sha256))
    return sceneApiJson(request, { error: 'invalid_hash' }, { status: 400 })
  const bytes = await request.arrayBuffer()
  try {
    await new DiskArtifactStore(resolveDefaultDatabasePath()).put(sha256, bytes)
  } catch (error) {
    if (error instanceof Error && error.message === 'Artifact hash mismatch') {
      return sceneApiJson(request, { error: 'hash_mismatch' }, { status: 400 })
    }
    throw error
  }
  return sceneApiJson(request, { sha256 })
}
