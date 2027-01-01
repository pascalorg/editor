import type { Material, Texture } from 'three'

/**
 * The finishes of the catalogue whose picture has no pattern, by preset id. Only their picture may be
 * shifted from place to place to hide that it repeats. In any other, a joint, a rib or a screw would
 * be stretched or doubled: a finish that is not listed is drawn with the UVs it has.
 *
 * Each was looked at, tile by tile, for the names do not tell. `flooring-ground13` (Earth Ground) is
 * jointed paving, `concrete-concrete007`, `013`, `027` and `045` show tie holes, blocks, boards and
 * ribs, and `concrete-drywall` lies among the concretes with its taped seam and its screws. Terrazzo
 * and travertine stay out too: a chip would show twice, and the bands would break.
 *
 * Read by the engine entry, which has no catalogue: `catalogue-finish.ts` says what a material is.
 */
export const UNPATTERNED_FINISHES: ReadonlySet<string> = new Set([
  'concrete-asphalt024a',
  'concrete-concrete006',
  'concrete-concrete014',
  'concrete-concrete034',
  'concrete-plaster',
  'concrete-plaster001',
  'concrete-plaster004',
  'concrete-polished',
  'concrete-raw',
  'concrete-stucco',
  'flooring-granite002a',
  'flooring-grass005',
  'flooring-grass008',
  'flooring-gravel020',
  'flooring-gravel023',
  'flooring-gravel031',
  'flooring-greenlabradorite',
  'flooring-greenquartzitea',
  'flooring-ground048',
  'flooring-ground066',
  'flooring-marble002',
  'flooring-marble007',
  'flooring-marble016',
  'flooring-marble023',
  'flooring-moss002',
  'flooring-snow006',
  'flooring-statuarettowhite',
  'flooring-woodchips001',
])

/** The preset of the catalogue a material wears, and the picture that comes with it. */
export type CatalogueFinish = { id: string; picture: string }

/** In `userData`, so that the copy a selection or a ghost makes looks like its source. */
export function markCatalogueFinish(material: Material, finish: CatalogueFinish | null) {
  if (finish) material.userData.pascalFinish = finish
  else delete material.userData.pascalFinish
}

const pictureSource = (map: Texture): unknown =>
  map.userData.pascalTextureRef?.src ?? map.userData.pascalTextureCacheKey

/** Whether a material wears a finish of the list. Known before its maps have landed. */
export function isUnpatterned(material: Material): boolean {
  const finish = material.userData?.pascalFinish as CatalogueFinish | undefined
  if (!finish?.picture || !UNPATTERNED_FINISHES.has(finish.id)) return false
  const { map } = material as Material & { map?: Texture | null }
  // The picture on it is still that of the preset, not one put there since or by a file.
  return !map || String(pictureSource(map)).includes(finish.picture)
}
