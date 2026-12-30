import type { AnyNode } from '@pascal-app/core'

/**
 * What a catalog files a plant under: its category, the leaves of the taxonomy, its tags. The
 * built-in plants are all `furniture` or `outdoor`, and only their tags and names tell.
 */
const FILED = new Set([
  'plant',
  'plants',
  'indoor-plant',
  'indoor-plants',
  'houseplant',
  'houseplants',
  'tree',
  'trees',
  'shrub',
  'shrubs',
  'hedge',
  'foliage',
  'greenery',
  'vegetation',
])

/** Whole words: a street lamp is no tree, and a fernery cabinet no fern. */
const NAMED =
  /\b(?:(?:house)?plants?|plante?s?|potted|foliage|greenery|vegetation|trees?|shrubs?|bush(?:es)?|hedges?|topiary|bonsai|cact(?:us|i)|succulents?|ferns?|ficus|fiddle[- ]leaf|monstera|philodendron|pothos|dracaena|sansevieria|strelitzia|bird of paradise|yucca|palms?|olives?|olivier|bamboo|ivy|orchids?|bouquets?|flowers?|branches)\b/i

/** A piece that is named after a plant, made of one, or made to hold one. */
const SOLID =
  /\b(?:stands?|racks?|shel(?:f|ves|ving)|book(?:case|shelf)|tables?|desks?|consoles?|sideboards?|credenzas?|cabinets?|cupboards?|wardrobes?|closets?|dressers?|drawers?|vanit(?:y|ies)|counters?|islands?|bars?|chairs?|armchairs?|stools?|bench(?:es)?|sofas?|couch(?:es)?|ottomans?|pou(?:f|ffe)s?|seat(?:s|ing)?|beds?|headboards?|nightstands?|tubs?|bathtubs?|sinks?|toilets?|appliances?|fridges?|ovens?|lamps?|lights?|lighting|chandeliers?|mirrors?|screens?|partitions?|panels?|doors?|columns?|pillars?|stairs?|furniture set|tree ?house|(?:coat|hall|cat|shoe) tree|trunk)\b/i

/** What it is comes last: a desk plant is a plant, and a plant desk is not. */
const PLANT_LAST =
  /(?<!\b(?:coat|hall|cat|shoe) )\b(?:(?:house)?plants?|trees?|ficus|ferns?|bonsai|cactus)\s*\d*$/i

const isFiled = (slugs: readonly (string | undefined)[] | undefined) =>
  !!slugs?.some((slug) => slug && FILED.has(slug.toLowerCase()))

/** Whether the thing itself is furniture: its name up to what it stands on, or has on it. */
function isSolid(name: string) {
  const [subject = ''] = name.trim().split(/\s+(?:on|in|with|by|under|for|and|[&+])\s+|\s*[,(]/i)
  return SOLID.test(subject) && !PLANT_LAST.test(subject)
}

/**
 * Whether a node is a plant: a cloud of leaves over a pot. The box around it is almost all air, and
 * as a solid it draws its own rectangle on the wall behind. The leaves keep their shadow maps and
 * the ambient occlusion of the screen.
 */
export function isSparseFoliage(node: AnyNode | undefined): boolean {
  let names: (string | undefined)[]
  let category: string | undefined
  let tags: readonly string[]
  if (node?.type === 'item') {
    const { asset } = node
    names = [node.name, asset.name]
    category = asset.category
    tags = [...(asset.tags ?? []), ...(asset.functionTags ?? [])]
  } else if (node?.type === 'procedural-item') {
    const { name, classification } = node.recipe
    names = [node.name, name]
    category = classification?.category
    tags = [...(classification?.tags ?? []), ...(classification?.functionTags ?? [])]
  } else return false
  const known = names.filter((name) => name !== undefined)
  // Tags are generous: a plant stand has the one of the plant. What it is called comes first.
  if (known.some(isSolid)) return false
  if (isFiled([category])) return true
  // So does a sofa in the colour of an olive, by the shelf that it is filed on.
  if (category && SOLID.test(category.replaceAll(/[-_]/g, ' '))) return false
  return isFiled(tags) || known.some((name) => NAMED.test(name))
}
