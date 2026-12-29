import { getCatalogMaterialById, type MaterialPresetPayload } from '@pascal-app/core'
import type { Material } from 'three'
import { markCatalogueFinish, UNPATTERNED_FINISHES } from './unpatterned-finish'

type Maps = Record<string, unknown>

/** The maps of the unpatterned presets, by the address of their picture. */
let known: Map<string, { id: string; maps: Maps }> | undefined
function knownFinishes() {
  known ??= new Map(
    [...UNPATTERNED_FINISHES].flatMap((id) => {
      const maps = getCatalogMaterialById(id)?.preset.maps
      return maps?.albedoMap ? [[maps.albedoMap, { id, maps }] as const] : []
    }),
  )
  return known
}

/**
 * Says on a material which finish of the catalogue it wears. The preset is recognised by its maps:
 * a ceiling and an opaque surface wear a copy of it with another side. One that puts other relief on
 * a picture of the catalogue is not of the catalogue.
 */
export function recordCatalogueFinish(material: Material, { maps }: MaterialPresetPayload) {
  const picture = maps.albedoMap
  const finish = picture ? knownFinishes().get(picture) : undefined
  const same =
    finish && Object.entries(maps).every(([slot, map]) => !map || map === finish.maps[slot])
  markCatalogueFinish(material, picture && same ? { id: finish.id, picture } : null)
}
