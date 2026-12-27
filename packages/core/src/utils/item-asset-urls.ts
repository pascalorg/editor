import { allowedAssetUrl } from '../schema/asset-url'
import { ItemNode } from '../schema/nodes/item'

const ITEM_TYPE = ItemNode.shape.type.unwrap().value

/**
 * Clears an item's `asset.thumbnail` and `asset.floorPlanUrl` when they fall
 * outside the `AssetUrl` allowlist, the same values `ItemNode` parsing drops.
 * Stored scenes keep their raw nodes, so this runs on load and at the save
 * boundary to make the stored copy match. Any other node, including a plugin
 * node with an `asset` record of its own, is returned untouched, as is an item
 * with nothing to clear.
 */
export function sanitizeItemAssetUrls<T>(node: T): T {
  const candidate = node as { type?: unknown; asset?: unknown } | null
  if (candidate?.type !== ITEM_TYPE) return node
  const asset = candidate.asset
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
