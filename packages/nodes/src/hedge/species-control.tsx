'use client'

import {
  HEDGE_PLANTS,
  HEDGE_SPECIES,
  type HedgeNode,
  type HedgePlant,
  hedgePlantOf,
  hedgeSeasonLeafColor,
  usePascalI18n,
} from '@pascal-app/core'
import { SelectControl } from '@pascal-app/editor'

/**
 * Picks the plant a hedge is grown from. The plant is stored and shapes and arranges its leaves;
 * choosing one also writes its usual leaf size, its colour in the hedge's season and its section,
 * which stay editable, and
 * clears any leaf direction set for the last plant. Height, width and leaf density stay as they are.
 * None is the plain foliage and changes nothing else.
 */
export function HedgeSpeciesControl({
  node,
  onUpdate,
}: {
  node: HedgeNode
  onUpdate: (patch: Partial<HedgeNode>) => void
}) {
  const i18n = usePascalI18n()
  const names: Record<HedgePlant, string> = {
    default: i18n._({ id: 'node.hedge.species.default', message: 'Default' }),
    boxwood: i18n._({ id: 'node.hedge.species.boxwood', message: 'Boxwood' }),
    yew: i18n._({ id: 'node.hedge.species.yew', message: 'Yew' }),
    privet: i18n._({ id: 'node.hedge.species.privet', message: 'Privet' }),
    laurel: i18n._({ id: 'node.hedge.species.laurel', message: 'Laurel' }),
    beech: i18n._({ id: 'node.hedge.species.beech', message: 'Beech' }),
    copperBeech: i18n._({ id: 'node.hedge.species.copperBeech', message: 'Copper beech' }),
    hornbeam: i18n._({ id: 'node.hedge.species.hornbeam', message: 'Hornbeam' }),
    leylandii: i18n._({ id: 'node.hedge.species.leylandii', message: 'Leylandii' }),
  }
  return (
    <SelectControl
      label={i18n._({ id: 'node.hedge.species.label', message: 'Species' })}
      onChange={(next: string) => {
        const plant = next as HedgePlant
        // Another plant points its leaves its own way: the last one's direction goes with it.
        const direction = { leafTilt: undefined, leafLean: undefined, leafWander: undefined }
        const leafColor = hedgeSeasonLeafColor(plant, node.season ?? 'summer')
        onUpdate(
          plant === 'default'
            ? { ...direction, species: plant }
            : { ...HEDGE_SPECIES[plant], leafColor, ...direction, species: plant },
        )
      }}
      options={HEDGE_PLANTS.map((name) => ({ label: names[name], value: name as string }))}
      value={hedgePlantOf(node.species)}
    />
  )
}
