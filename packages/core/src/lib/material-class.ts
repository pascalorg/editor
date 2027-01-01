import type { MaterialCategory } from '../material-kinds'
import {
  getCatalogMaterialById,
  getDynamicLibraryMaterials,
  MATERIAL_CATALOG,
  type MaterialCatalogItem,
  parseMaterialRef,
} from '../material-library'
import type { MaterialClass, SceneMaterial } from '../schema'
import type { MaterialPreset } from '../schema/material'

type Materials = Readonly<Record<string, SceneMaterial>>

const CATEGORY_CLASS: Partial<Record<MaterialCategory, MaterialClass>> = {
  colors: 'paint',
  wood: 'wood',
  siding: 'cladding',
  tile: 'ceramic',
  metal: 'metal',
  stone: 'stone',
  fabric: 'textile',
  carpet: 'textile',
  leather: 'leather',
  concrete: 'masonry',
  brick: 'masonry',
  roofing: 'roofing',
  ground: 'ground',
  glass: 'glass',
}

const PRESET_CLASS: Partial<Record<MaterialPreset, MaterialClass>> = {
  brick: 'masonry',
  concrete: 'masonry',
  plaster: 'masonry',
  wood: 'wood',
  glass: 'glass',
  metal: 'metal',
  tile: 'ceramic',
  marble: 'stone',
}

/** Read first: a material named for a fabric or for upholstery is one, whatever else it says. */
const SOFT_NAMES: readonly [RegExp, MaterialClass][] = [
  [/\b(?:leather|suede|leatherette)\b/i, 'leather'],
  [
    /\b(?:fabric|textile|linen|cotton|wool|velvet|boucle|tweed|chenille|felt|canvas|carpet|rug|upholster(?:y|ed)|cushions?|pillows?|curtains?|drapes?)\b/i,
    'textile',
  ],
]

/** What a panel is for says more than what it is made of: a brass ceiling coffer is a ceiling. */
const PANEL_NAMES: readonly [RegExp, MaterialClass][] = [
  [/\b(?:ceilings?|coffer(?:s|ed)?|soffits?)\b/i, 'ceiling'],
  [/\b(?:cladding|siding|rainscreen|facades?)\b/i, 'cladding'],
]

/** Read only on a material with maps: on a flat one, slate, walnut or copper is as often a colour. */
const STUFF_NAMES: readonly [RegExp, MaterialClass][] = [
  [/\b(?:glass|glazing|mirror)\b/i, 'glass'],
  [/\b(?:metal(?:lic)?|brass|bronze|steel|chrome|copper|alumini?um|iron|nickel|zinc)\b/i, 'metal'],
  [/\b(?:stone|marble|travertine|granite|limestone|onyx|slate|terrazzo|basalt)\b/i, 'stone'],
  [/\b(?:ceramic|porcelain|tiles?|mosaic)\b/i, 'ceramic'],
  [/\b(?:concrete|bricks?|plaster|stucco)\b/i, 'masonry'],
  [/\b(?:roofing|shingles?)\b/i, 'roofing'],
  [/\b(?:wood|oak|walnut|teak|mahogany|timber|parquet|veneer|cedar)\b/i, 'wood'],
]

const namedClass = (name: string, names: readonly [RegExp, MaterialClass][]) =>
  names.find(([words]) => words.test(name))?.[1]

/** Plain words: accents, digits and separators gone, camelCase split. */
const spaced = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z]+/g, ' ')

/** The library entries by the image they show, so a tinted copy is read as what it copies. */
let imageIndex: { size: number; entries: Map<string, MaterialCatalogItem> } | undefined

/** The library material a scene material was copied from: the one showing the same image. */
export function libraryEntryOfCopy(material: SceneMaterial): MaterialCatalogItem | undefined {
  const url = material.material.texture?.url
  if (!url) return undefined
  const dynamic = getDynamicLibraryMaterials()
  const size = MATERIAL_CATALOG.length + dynamic.length
  if (imageIndex?.size !== size) {
    const entries = new Map<string, MaterialCatalogItem>()
    for (const entry of [...MATERIAL_CATALOG, ...dynamic]) {
      const image = entry.preset?.maps.albedoMap
      if (image && !entries.has(image)) entries.set(image, entry)
    }
    imageIndex = { size, entries }
  }
  return imageIndex.entries.get(url)
}

function sceneMaterialClass(entry: SceneMaterial): MaterialClass | undefined {
  if (entry.class) return entry.class
  const name = spaced(entry.name)
  const said = namedClass(name, SOFT_NAMES) ?? namedClass(name, PANEL_NAMES)
  if (said) return said
  const copied = libraryEntryOfCopy(entry)
  if (copied) return CATEGORY_CLASS[copied.category]
  const { preset, properties, texture } = entry.material
  if (preset && PRESET_CLASS[preset]) return PRESET_CLASS[preset]
  if (texture) return namedClass(name, STUFF_NAMES)
  if ((properties?.metalness ?? 0) >= 0.85) return 'metal'
  if ((properties?.transmission ?? 0) >= 0.5) return 'glass'
  return undefined
}

/**
 * The class of the material a ref names: the library's category, or what a scene material says it
 * is, else its name, the library material it copies and its preset. Undefined when nothing says:
 * an unknown class is never held against a surface.
 */
export function materialClassOf(ref: string, materials?: Materials): MaterialClass | undefined {
  const parsed = parseMaterialRef(ref.includes(':') ? ref : `library:${ref}`)
  if (!parsed) return undefined
  if (parsed.kind === 'scene') {
    const entry = materials?.[parsed.id]
    return entry && sceneMaterialClass(entry)
  }
  const entry = getCatalogMaterialById(parsed.id)
  return entry && CATEGORY_CLASS[entry.category]
}

/** Slot names that are cloth or padding on any piece. */
const SOFT_SLOT =
  /\b(?:cushions?|upholster(?:y|ed)|throws?|velvet|pillows?|mattress(?:es)?|duvets?|bedding|blankets?|fabric)\b/i
/** A seat is padded on these; on a bench or a stool it can be timber, stone or metal. */
const SEAT_SLOT = /\bseats?\b/i
const UPHOLSTERED = /\b(?:sofas?|couch(?:es)?|arm ?chairs?|loveseats?|chaises?|ottomans?|poufs?)\b/i
/** The hard parts of a soft piece: a cushion's stud, a velvet rope's post, a throw's rail. */
const HARD_PART =
  /\b(?:legs?|foot|feet|frames?|bases?|shells?|rails?|rods?|rings?|hooks?|studs?|nails?|buttons?|zips?|trims?|posts?|poles?|supports?|stands?|hardware|brass|metal|steel|wood(?:en)?|timber|lamps?|lights?)\b/i

/** Whether a slot of a piece is cloth or padding, by its name (and the piece's, for a seat). */
export function isSoftSlot(slot: string, piece = ''): boolean {
  const name = spaced(slot)
  if (HARD_PART.test(name)) return false
  return SOFT_SLOT.test(name) || (SEAT_SLOT.test(name) && UPHOLSTERED.test(spaced(piece)))
}

const SOFT_CLASSES: ReadonlySet<MaterialClass> = new Set(['textile', 'leather', 'paint'])

/** The class of a hard finish put on a soft slot, or undefined when the two go together. */
export function hardClassOnSoftSlot(
  slot: string,
  piece: string,
  ref: string,
  materials?: Materials,
): MaterialClass | undefined {
  if (!isSoftSlot(slot, piece)) return undefined
  const found = materialClassOf(ref, materials)
  return found && !SOFT_CLASSES.has(found) ? found : undefined
}
