import { allowedAssetUrl } from '../schema/asset-url'
import type { ItemNode } from '../schema/nodes/item'
import { scriptImages } from './geometry-script-node'

export const ITEM_FALLBACK_ICON = '/icons/item.webp'

/**
 * The image to show for an item. A node in memory may not have been parsed
 * (live sync, a plugin, an unsanitized store), so the asset thumbnail is
 * checked against `AssetUrl` here: the result goes straight to the browser or
 * the image optimizer.
 */
export function itemThumbnailUrl(node: Pick<ItemNode, 'type' | 'source' | 'asset'>): string {
  return (
    scriptImages(node)?.thumbnail ?? allowedAssetUrl(node.asset?.thumbnail) ?? ITEM_FALLBACK_ICON
  )
}

/** The item's top-down floor-plan image when `AssetUrl` accepts it. */
export function itemFloorPlanUrl(
  node: Pick<ItemNode, 'type' | 'source' | 'asset'>,
): string | undefined {
  return allowedAssetUrl(scriptImages(node)?.floorPlan ?? node.asset?.floorPlanUrl)
}
