import type { Texture } from 'three'

export const SMALL_MOVING_RECORDINGS = 4
export const SMALL_MOVING_RECORD_MS = 3.5
export const LARGE_MOVING_RECORDINGS = 12
export const LARGE_MOVING_RECORD_MS = 8.0
export const LARGE_SCENE_OPAQUE_THRESHOLD = 400

export type TextureUpdater = {
  updateTexture(texture: Texture): number | null | undefined
}

export type SamplerBindingLike = {
  texture?: Texture
  textureNode?: { value: Texture }
  version?: number
  generation?: number | null
  isStorageTexture?: boolean
}

/**
 * Scales the per-frame moving bundle recording budget up for dense multi-storey scenes
 * while preserving the tighter budget for small scenes.
 */
export function movingRecordingBudget(totalOpaque: number): {
  maxRecordings: number
  maxRecordMs: number
} {
  if (totalOpaque >= LARGE_SCENE_OPAQUE_THRESHOLD) {
    return {
      maxRecordings: LARGE_MOVING_RECORDINGS,
      maxRecordMs: LARGE_MOVING_RECORD_MS,
    }
  }
  return {
    maxRecordings: SMALL_MOVING_RECORDINGS,
    maxRecordMs: SMALL_MOVING_RECORD_MS,
  }
}

/**
 * Selects up to `maxRecordings` buckets needing recording by descending item count
 * so large buckets warm first without altering `ready` submission order.
 */
export function selectMovingAdmissions<T extends { items: readonly unknown[] }>(
  buckets: readonly T[],
  needsRecord: (bucket: T) => boolean,
  maxRecordings: number,
): Set<T> {
  if (maxRecordings <= 0 || buckets.length === 0) return new Set()
  const candidates: T[] = []
  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i]!
    if (needsRecord(bucket)) candidates.push(bucket)
  }
  candidates.sort((a, b) => b.items.length - a.items.length)
  if (candidates.length > maxRecordings) candidates.length = maxRecordings
  return new Set(candidates)
}

/**
 * Keeps a large bucket warm when only a minority of members changed within the same pass version.
 */
export function shouldKeepWarmOnMinorityEdit(params: {
  samePassVersion: boolean
  editedCount: number
  itemCount: number
  memberCount: number
}): boolean {
  return (
    params.samePassVersion &&
    params.editedCount > 0 &&
    params.editedCount * 4 < params.itemCount &&
    params.memberCount >= 16
  )
}

/**
 * Synchronizes a sampler binding after an in-place texture version increment when Three
 * keeps the underlying GPU texture generation intact, avoiding unnecessary bundle bailouts.
 */
export function syncInPlaceTextureBinding(
  binding: SamplerBindingLike,
  textures?: TextureUpdater,
  checkTextureNode = false,
): boolean {
  const texture = binding.texture
  if (!texture) return false
  if (checkTextureNode && binding.textureNode && binding.textureNode.value !== texture) return false
  if (binding.version === texture.version) return true
  if (!textures || binding.generation == null) return false
  const generation = textures.updateTexture(texture)
  if (generation === binding.generation) {
    binding.version = texture.version
    return true
  }
  return false
}
