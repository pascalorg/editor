import {
  type AnyNode,
  type AnyNodeId,
  activeItemAnimationCount,
  findLevelAncestorId,
  getScaledDimensions,
  type ItemNode,
  isItemAnimationActive,
  subscribeItemPlayback,
} from '@pascal-app/core'

export const INTERIOR_CULL_NODE_TYPES: ReadonlySet<string> = new Set([
  'item',
  'procedural-item',
  'plant',
  'shelf',
  'cabinet',
  'kitchen-cabinet',
  'cabinet-module',
])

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
// Only known indoor furnishings qualify for a size LOD through glass. Do not
// treat generic scripted assets (often entire façades) as props by their size.
export const DECOR_CATEGORIES = new Set([
  'armchair',
  'chair',
  'coffee-table',
  'decoration',
  'dining-chairs',
  'lamp',
  'lamps',
  'table',
  'tables',
  'armchairs',
  'bed',
  'bedside-table',
  'bedside-tables',
  'benches',
  'chairs',
  'coffee-tables',
  'decor',
  'desk',
  'double-beds',
  'floor-lamps',
  'furniture',
  'indoor-plants',
  'office-chairs',
  'rug',
  'rugs',
  'seating',
  'sofa',
  'sofas',
  'table-lamps',
  'wardrobes',
])
export const RING_CATEGORIES = new Set([...DECOR_CATEGORIES, 'clutter', 'prop', 'props'])
export const SILHOUETTE_ROOM =
  /atrium|lobby|skylight|gallery|galerie|corridor|coursive|dining|restaurant|sky bar|skyview|panoram|helipad|belvedere|al muntaha/i

export function isSilhouetteLevel(level: AnyNode | undefined) {
  return SILHOUETTE_ROOM.test(level?.name ?? '')
}
export const STATIC_FURNISHINGS = new Set([
  ...RING_CATEGORIES,
  'beds',
  'tubs',
  'bathtubs',
  'sinks',
  'toilets',
])

const BELOW_SLAB_FURNISHINGS = new Set([
  ...STATIC_FURNISHINGS,
  'showers',
  'plant',
  'light',
  'dining-tables',
  'stools',
  'counters',
  'bar',
])

export const INDOOR_FURNISHINGS = new Set([
  ...BELOW_SLAB_FURNISHINGS,
  'bookcases',
  'cabinets',
  'carpet',
  'chandelier',
  'chandeliers',
  'curtains',
  'drapery',
  'bed canopy',
  'joinery',
  'wall art',
  'pendant',
  'desks',
  'dressers',
  'mirrors',
  'nightstands',
  'ottomans',
  'shelves',
  'televisions',
  'tv',
  'wardrobe',
])

let playbackRevision = 0
subscribeItemPlayback(() => playbackRevision++)
export function getItemPlaybackRevision() {
  return playbackRevision
}

export function declaredMaxExtent(node: AnyNode): number {
  let maxExtent = 0
  if (node.type === 'item') {
    const item = node as ItemNode
    const [w, h, d] = getScaledDimensions(item)
    maxExtent = Math.max(maxExtent, w, h, d)
    const bounds = item.source?.manifest?.bounds
    if (bounds) {
      const [sx, sy, sz] = item.scale
      maxExtent = Math.max(
        maxExtent,
        Math.abs((bounds.max[0] - bounds.min[0]) * sx),
        Math.abs((bounds.max[1] - bounds.min[1]) * sy),
        Math.abs((bounds.max[2] - bounds.min[2]) * sz),
      )
    }
    return maxExtent
  }
  const maybeDims = (
    node as { asset?: { dimensions?: readonly number[] }; scale?: readonly number[] }
  ).asset?.dimensions
  if (Array.isArray(maybeDims) && maybeDims.length === 3) {
    const maybeScale = (node as { scale?: readonly number[] }).scale
    for (let axis = 0; axis < 3; axis++) {
      const dim = maybeDims[axis]
      const s = maybeScale?.[axis] ?? 1
      if (typeof dim === 'number' && Number.isFinite(dim)) {
        maxExtent = Math.max(maxExtent, Math.abs(dim * (Number.isFinite(s) ? s : 1)))
      }
    }
  }
  return maxExtent
}

export function isDecorAsset(
  node: AnyNode | undefined,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  rings = false,
): node is ItemNode {
  return !(
    node?.type !== 'item' ||
    node.transversal ||
    node.asset.interactive ||
    !(rings ? RING_CATEGORIES : DECOR_CATEGORIES).has(node.asset.category) ||
    declaredMaxExtent(node) > (rings ? 3.5 : 3.2) ||
    isSilhouetteLevel(nodes[levelId]) ||
    (typeof node.metadata?.role === 'string' && PROTECTED_EXTERIOR_ROLES.has(node.metadata.role))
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
): node is ItemNode {
  return !!(
    node?.type === 'item' &&
    !node.transversal &&
    BELOW_SLAB_FURNISHINGS.has(node.asset.category) &&
    (packed ||
      (!node.asset.interactive?.effects?.some((effect) => effect.kind === 'animation') &&
        !node.source?.manifest.animations?.length)) &&
    declaredMaxExtent(node) <= 5 &&
    !(
      typeof node.metadata?.role === 'string' && PROTECTED_EXTERIOR_ROLES.has(node.metadata.role)
    ) &&
    findLevelAncestorId(node.id, nodes as Record<AnyNodeId, AnyNode>) === levelId
  )
}

export function isStaticFurnishing(
  node: AnyNode | undefined,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): node is ItemNode {
  return !!(
    node?.type === 'item' &&
    !node.asset.interactive &&
    STATIC_FURNISHINGS.has(node.asset.category) &&
    isBelowSlabFurnishing(node, levelId, nodes)
  )
}

export function anyFurnishingMoving(ids: ReadonlySet<string>) {
  if (activeItemAnimationCount()) for (const id of ids) if (isItemAnimationActive(id)) return true
  return false
}
