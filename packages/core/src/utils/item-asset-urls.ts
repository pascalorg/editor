import { allowedAssetUrl } from '../schema/asset-url'

/**
 * Clears `asset.thumbnail` and `asset.floorPlanUrl` when they fall outside the
 * `AssetUrl` allowlist, the same values `ItemNode` parsing drops. `asset` is
 * the item asset record; no other node carries one. Stored scenes keep their
 * raw nodes, so this runs on load and at the save boundary to make the stored
 * copy match. Returns `node` itself when nothing changes.
 */
export function sanitizeItemAssetUrls<T>(node: T): T {
  const asset = (node as { asset?: unknown } | null)?.asset
  if (!asset || typeof asset !== 'object' || Array.isArray(asset)) return node
  const { thumbnail, floorPlanUrl, ...rest } = asset as Record<string, unknown>
  const badThumbnail =
    thumbnail !== undefined && thumbnail !== '' && allowedAssetUrl(thumbnail) === undefined
  const badFloorPlan = floorPlanUrl !== undefined && allowedAssetUrl(floorPlanUrl) === undefined
  if (!badThumbnail && !badFloorPlan) return node
  return {
    ...(node as object),
    asset: {
      ...rest,
      ...(thumbnail === undefined ? {} : { thumbnail: badThumbnail ? '' : thumbnail }),
      ...(badFloorPlan ? {} : { floorPlanUrl }),
    },
  } as T
}
