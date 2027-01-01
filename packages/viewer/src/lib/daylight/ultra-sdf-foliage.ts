import { type AnyNode, nodeRegistry } from '@pascal-app/core'
import {
  type ThingLabels,
  viewerContribution,
  viewerContributionOfKind,
} from '../viewer-contribution'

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

/** A works, or a vegetable. */
const NO_PLANT =
  /\b(?:(?:power|nuclear|energy|cogeneration|geothermal|hydro(?:electric)?|solar|wind|coal|gas|oil|steam|treatment|purification|filtration|desalination|sewage|waste(?:water)?|recycling|pumping|manufacturing|production|process(?:ing)?|industrial|assembly|chemical|petrochemical|pharmaceutical|bottling|pack(?:ag)?ing|steel|cement|concrete|asphalt|batch(?:ing)?|car|auto(?:motive|mobile)?|textile|boiler|heating|cooling|chiller|refrigeration|hvac|mechanical|egg)[- ]?plants?|plants? (?:rooms?|machinery|equipment))\b/i

/** The parts of a plant that a recipe names: what makes one of it, and what else it may have. */
const LEAVES = /\b(?:foliage|leaves|fronds?|greenery|needles|flowers?|bloss?oms?|blooms?)\b/i
const REST =
  /\b(?:(?:flower ?)?pots?|planters?|vases?|urns?|baskets?|troughs?|saucers?|soil|earth|compost|moss|gravel|pebbles?|mulch|trunks?|bark|stems?|stalks?|canes?|twigs?|branch(?:es)?|roots?|leaf|petals?|buds?|crown|canopy|rims?|liners?|base|stand|legs?|feet)\b/i
const HOLDER = /\b(?:pots?|planters?|vases?|urns?|baskets?|troughs?|soil|trunks?|flower ?pots?)\b/i

/** File names join their words in other ways: `Ficus_01`, `PottedFicus`, `ficus2`. */
const words = (name: string) =>
  name
    .replace(/_+/g, ' ')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{L})(\d)|(\d)(\p{L})/gu, '$1$3 $2$4')
    .replace(/\bbuilt in\b/gi, 'built-in')

const isFiled = (slugs: readonly (string | undefined)[] | undefined) =>
  !!slugs?.some((slug) => slug && FILED.has(slug.toLowerCase()))

/** Whether the thing itself is no plant: its name up to what it stands on, or has on it. */
function isSolid(name: string) {
  const [subject = ''] = name.trim().split(/\s+(?:on|in|with|by|under|for|and|[&+])\s+|\s*[,(]/i)
  return NO_PLANT.test(subject) || (SOLID.test(subject) && !PLANT_LAST.test(subject))
}

/** Whether what a thing is called tells of a plant. `null` where it tells of something else. */
function readNames(names: readonly string[]): boolean | null {
  const known = names.map(words)
  // Tags are generous: a plant stand has the one of the plant. What it is called comes first.
  return known.some(isSolid) ? null : known.some((name) => NAMED.test(name))
}

/** A recipe that builds leaves and what they grow from, and nothing else. */
function growsLeaves(parts: readonly { id: string; label: string }[]) {
  const named = parts.map(({ id, label }) => words(`${label} ${id}`).replaceAll('-', ' '))
  return (
    named.some((name) => LEAVES.test(name)) &&
    named.some((name) => HOLDER.test(name)) &&
    named.every((name) => LEAVES.test(name) || REST.test(name))
  )
}

type Published = { kind?: unknown; label?: unknown; foliage?: unknown }

/** Whether the kind of a node has plants at all. */
export const mayBeFoliage = (node: AnyNode) => !!viewerContribution(node)?.thingLabels

/** What a published scene says that a node is: no asset and no recipe is left there to tell. */
export const publishedKind = (node: AnyNode): { kind: string; foliage?: boolean } =>
  mayBeFoliage(node) ? { kind: node.type, foliage: isSparseFoliage(node) } : { kind: node.type }

/**
 * `isSparseFoliage` for what is published. An older one only has the names of its nodes, which are
 * read for every kind but those that are known to have no plants.
 */
export function isPublishedFoliage({ kind, label, foliage }: Published): boolean {
  if (typeof kind !== 'string') return false
  if (typeof foliage === 'boolean') return foliage
  if (nodeRegistry.get(kind) && !viewerContributionOfKind(kind)?.thingLabels) return false
  return typeof label === 'string' && readNames([label]) === true
}

const known = new WeakMap<AnyNode, boolean>()

/**
 * Whether a node is a plant: a cloud of leaves over a pot. The box around it is almost all air, and
 * as a solid it draws its own rectangle on the wall behind. The leaves keep their shadow maps and
 * the ambient occlusion of the screen. Its kind says what to read: `thingLabels`.
 */
export function isSparseFoliage(node: AnyNode): boolean {
  const labelsOf = viewerContribution(node)?.thingLabels
  if (!labelsOf) return false
  let plant = known.get(node)
  if (plant === undefined) {
    plant = readsAsPlant(labelsOf(node))
    known.set(node, plant)
  }
  return plant
}

/** The plants of a scene, for a worker, where no kind is registered. */
export const foliageIds = (nodes: Readonly<Record<string, AnyNode>>): string[] =>
  Object.values(nodes).flatMap((node) => (isSparseFoliage(node) ? [node.id] : []))

function readsAsPlant({ names, category, tags = [], parts = [] }: ThingLabels): boolean {
  const named = readNames(names.filter((name) => name !== undefined))
  if (named === null || [category, ...tags].some((slug) => slug && NO_PLANT.test(slug)))
    return false
  if (isFiled([category])) return true
  // So does a sofa in the colour of an olive, by the shelf that it is filed on.
  if (category && SOLID.test(category.replaceAll(/[-_]/g, ' '))) return false
  return named || growsLeaves(parts) || isFiled(tags)
}
