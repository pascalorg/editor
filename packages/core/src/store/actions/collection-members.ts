import type { AnyNodeId } from '../../schema'
import type { Collection, CollectionId } from '../../schema/collections'

/** The collections `id` belongs to: membership lives on the collection for every kind. */
export function collectionIdsOf(
  collections: Readonly<Record<CollectionId, Collection>>,
  id: AnyNodeId,
): CollectionId[] {
  return (Object.values(collections) as Collection[])
    .filter((collection) => collection.nodeIds.includes(id))
    .map((collection) => collection.id)
}

/** Membership lives on the collection; only items mirror it, so every collection is checked. */
export function removeFromCollections(
  collections: Record<CollectionId, Collection>,
  id: AnyNodeId,
) {
  for (const [collectionId, collection] of Object.entries(collections) as [
    CollectionId,
    Collection,
  ][]) {
    if (collection.nodeIds.includes(id))
      collections[collectionId] = {
        ...collection,
        nodeIds: collection.nodeIds.filter((nodeId) => nodeId !== id),
      }
  }
}
