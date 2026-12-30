import { type AnyNode, type Furnishing, getScaledDimensions } from '@pascal-app/core'
import type { ItemNode } from './schema'

// What the catalog calls the pieces it holds. Only names known to be indoor furniture are listed: a
// scripted asset with a generic name can be an entire facade. Each list holds the one before it.
const DECOR = [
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
]
const PROPS = [...DECOR, 'clutter', 'prop', 'props']
const STILL = [...PROPS, 'beds', 'tubs', 'bathtubs', 'sinks', 'toilets']
const ON_FLOOR = [
  ...STILL,
  'showers',
  'plant',
  'light',
  'dining-tables',
  'stools',
  'counters',
  'bar',
]
const INDOOR = [
  ...ON_FLOOR,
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
]

type Kind = Pick<Furnishing, 'indoor' | 'onFloor' | 'still' | 'prop'>
const kinds = new Map<string, Kind>()
const say = (categories: string[], kind: Kind) => {
  for (const category of categories) kinds.set(category, { ...kinds.get(category), ...kind })
}
say(INDOOR, { indoor: true })
say(ON_FLOOR, { onFloor: true })
say(STILL, { still: true })
say(PROPS, { prop: 'clutter' })
say(DECOR, { prop: 'decor' })

/** What an item is as furniture, read from its catalog entry and from the model it was made from. */
export function itemFurnishes(node: AnyNode): Furnishing {
  const { asset, source, scale } = node as ItemNode
  const size = getScaledDimensions(node as ItemNode)
  const bounds = source?.manifest?.bounds
  const drawn = bounds
    ? scale.map((factor, axis) => Math.abs((bounds.max[axis]! - bounds.min[axis]!) * factor))
    : []
  return {
    ...kinds.get(asset.category),
    size,
    extent: Math.max(0, ...size, ...drawn),
    interactive: !!asset.interactive,
    animated:
      !!asset.interactive?.effects?.some((effect) => effect.kind === 'animation') ||
      !!source?.manifest?.animations?.length,
    hung: !!asset.attachTo,
  }
}
