import {
  type AnyNode,
  type AnyNodeId,
  activeItemAnimationCount,
  findLevelAncestorId,
  furnishingOf,
  isItemAnimationActive,
  subscribeItemPlayback,
} from '@pascal-app/core'

export const PROTECTED_EXTERIOR_ROLES: ReadonlySet<string> = new Set([
  'architecture',
  'structural',
  'shell',
  'curtain-wall',
  'animated-leaf',
  'landmark',
  'wall',
  'floor',
  'slab',
  'stairs',
  'stair',
  'door',
  'window',
  'glass',
  'roof',
  'ceiling',
  'facade',
  'structure',
  'balcony',
  'atrium',
  'gallery',
  'terrace',
  'exterior',
  'envelope',
  'outdoor',
  'glazing',
  'railing',
])
export const SILHOUETTE_ROOM =
  /atrium|lobby|skylight|gallery|galerie|corridor|coursive|dining|restaurant|sky bar|skyview|panoram|helipad|belvedere|al muntaha/i

export function isSilhouetteLevel(level: AnyNode | undefined) {
  return SILHOUETTE_ROOM.test(level?.name ?? '')
}

let playbackRevision = 0
subscribeItemPlayback(() => playbackRevision++)
export function getItemPlaybackRevision() {
  return playbackRevision
}

/** Metres, or 0 for a piece that does not say: only what is measured of it can rule it out. */
export function declaredMaxExtent(node: AnyNode): number {
  const furnishing = furnishingOf(node)
  return furnishing?.extent ?? Math.max(0, ...(furnishing?.size ?? []))
}

const inProtectedRole = ({ metadata }: AnyNode) =>
  typeof metadata?.role === 'string' && PROTECTED_EXTERIOR_ROLES.has(metadata.role)

const isTransversal = (node: AnyNode) => !!(node as { transversal?: unknown }).transversal

/** `rings`: for the fade by rings of distance, which small clutter joins. */
export function isDecorAsset(
  node: AnyNode | undefined,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  rings = false,
): node is AnyNode {
  const furnishing = node && furnishingOf(node)
  return !!(
    furnishing?.size &&
    !isTransversal(node!) &&
    !furnishing.interactive &&
    (rings ? furnishing.prop : furnishing.prop === 'decor') &&
    declaredMaxExtent(node!) <= (rings ? 3.5 : 3.2) &&
    !isSilhouetteLevel(nodes[levelId]) &&
    !inProtectedRole(node!)
  )
}

// A settled NodeBatch contains baked, rigid placements even when its owners
// have switch controls or dormant clips. Loose animated leaves have no such
// guarantee. Neither case grants a room, ceiling or distance-based hold.
export function isBelowSlabFurnishing(
  node: AnyNode | undefined,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  packed = false,
): node is AnyNode {
  const furnishing = node && furnishingOf(node)
  return !!(
    furnishing?.size &&
    furnishing.onFloor &&
    !isTransversal(node!) &&
    (packed || !furnishing.animated) &&
    declaredMaxExtent(node!) <= 5 &&
    !inProtectedRole(node!) &&
    findLevelAncestorId(node!.id, nodes as Record<AnyNodeId, AnyNode>) === levelId
  )
}

export function isStaticFurnishing(
  node: AnyNode | undefined,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): node is AnyNode {
  const furnishing = node && furnishingOf(node)
  return !!(
    furnishing?.still &&
    !furnishing.interactive &&
    isBelowSlabFurnishing(node, levelId, nodes)
  )
}

export function anyFurnishingMoving(ids: ReadonlySet<string>) {
  if (activeItemAnimationCount()) for (const id of ids) if (isItemAnimationActive(id)) return true
  return false
}
