import { foldRoomName } from '../building/room-use'
import type { MaterialCategory } from '../material-kinds'
import {
  getLibraryMaterialIdFromRef,
  getSceneMaterialIdFromRef,
  isCommunityMaterialId,
} from '../material-library'
import type { MaterialClass, SceneMaterial } from '../schema'
import type { FinishFact } from './room-finishes'

/** `unknown` is a finish the nodes cannot name (an inline material, a scene ref with no scene
 *  materials at hand, a script-built face): a check never fires on what it cannot read. */
export type Tiled = 'yes' | 'no' | 'unknown'

type Materials = Readonly<Record<string, SceneMaterial>> | undefined

const TILE_WORDS =
  /tile|ceramic|cerame|mosaic|mosaique|terracotta|terre cuite|tomette|zellige|azulejo|porcelain|\bgres\b|marble|statuar|carrel|carreau|faience|marbre/

/** What a made material's name says it is, read in this order: "wood-look tile" is tile, "marble plaster" is plaster. */
const MADE_WORDS: readonly [RegExp, Tiled][] = [
  [
    /\b(?:tile[sd]?|tiling|ceramics?|ceramique|cerame|porcelain|mosaics?|mosaique|zelliges?|azulejos?|tomettes?|carrelages?|carreaux?|faience|gres)\b/,
    'yes',
  ],
  [
    /\b(?:plaster\w*|platre|stucco|limewash|lime(?! green)|chaux|enduit|paint(?:ed)?|peinture|wood(?:en)?|bois|timber|parquet|wallpaper|papier peint|fabric|textile|linen)\b/,
    'no',
  ],
  [
    /\b(?:stones?|pierre|marble|marbre|limestone|travertine?|granite?|slate|ardoise|terrazzo|terracotta|concrete|beton|bricks?|briques?)\b/,
    'yes',
  ],
]

const madeOf = (name: string): Tiled =>
  MADE_WORDS.find(([words]) => words.test(foldRoomName(name).replace(/[^a-z0-9]+/g, ' ')))?.[1] ??
  'unknown'

/**
 * A community material's kind, where its name says nothing. `concrete` is left out: the host files
 * plaster there too.
 */
const COMMUNITY_KIND: Partial<Record<MaterialCategory, Tiled>> = {
  tile: 'yes',
  stone: 'yes',
  brick: 'yes',
  colors: 'no',
  wood: 'no',
  wallpaper: 'no',
  fabric: 'no',
  carpet: 'no',
  leather: 'no',
}

const CLASS_TILED: Partial<Record<MaterialClass, Tiled>> = {
  ceramic: 'yes',
  stone: 'yes',
  paint: 'no',
  wood: 'no',
  textile: 'no',
  leather: 'no',
}

/** Whether a finish is a community material (`library:mtl_…`), which only a host that registered it can name. */
export const isCommunityFinish = (fact: FinishFact) =>
  isCommunityMaterialId(getLibraryMaterialIdFromRef(fact.ref ?? undefined) ?? '')

/**
 * Whether one finish is tile: the library's own kind, else its words. "Stone Tile" is filed under
 * stone and "Statuaretto White" (white marble flooring) under stone too, so the kind alone misses
 * both. A material the maker generated is read from what it is made of, as its name may say
 * anything: a tile or marble preset is tile, a flat colour is paint, and a texture is what its class
 * or its name says, else could be either. A community material is read by its name, then its kind;
 * stone, concrete and brick count as tile there, plaster, paint and wood do not.
 */
export function finishTiled(fact: FinishFact, materials?: Materials): Tiled {
  if (fact.ref === null) return fact.name === 'default' ? 'no' : 'unknown'
  if (isCommunityFinish(fact)) {
    const named = madeOf(fact.name.replace(/^library:mtl_/, ''))
    return named === 'unknown'
      ? (COMMUNITY_KIND[fact.kind as MaterialCategory] ?? 'unknown')
      : named
  }
  if (fact.kind === 'tile') return 'yes'
  // A written colour (#rrggbb, what a dressing layer paints with) is flat paint.
  if (/^#[0-9a-f]{6}$/i.test(fact.ref)) return 'no'
  if (TILE_WORDS.test(foldRoomName(`${fact.name} ${fact.ref}`))) return 'yes'
  const sceneId = getSceneMaterialIdFromRef(fact.ref)
  if (sceneId) {
    const entry = materials?.[sceneId]
    if (!entry) return 'unknown'
    const made = entry.material
    if (made.preset === 'tile' || made.preset === 'marble') return 'yes'
    if (!made.texture) return 'no'
    return (entry.class && CLASS_TILED[entry.class]) ?? madeOf(entry.name)
  }
  return fact.name === fact.ref ? 'unknown' : 'no'
}
