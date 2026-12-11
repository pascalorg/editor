'use client'

import {
  HEDGE_SPECIES,
  type HedgeNode,
  type HedgeSpecies,
  hedgeSpeciesOf,
  usePascalI18n,
} from '@pascal-app/core'
import { SelectControl } from '@pascal-app/editor'

const CUSTOM = 'custom'

/**
 * Picks the plant a hedge is grown from: one write of that plant's foliage and section. The
 * species is read back from those values, so a hedge whose values match none shows as custom.
 */
export function HedgeSpeciesControl({
  node,
  onUpdate,
}: {
  node: HedgeNode
  onUpdate: (patch: Partial<HedgeNode>) => void
}) {
  const i18n = usePascalI18n()
  const names: Record<HedgeSpecies, string> = {
    boxwood: i18n._({ id: 'node.hedge.species.boxwood', message: 'Boxwood' }),
    yew: i18n._({ id: 'node.hedge.species.yew', message: 'Yew' }),
    privet: i18n._({ id: 'node.hedge.species.privet', message: 'Privet' }),
    laurel: i18n._({ id: 'node.hedge.species.laurel', message: 'Laurel' }),
    beech: i18n._({ id: 'node.hedge.species.beech', message: 'Beech' }),
    copperBeech: i18n._({ id: 'node.hedge.species.copperBeech', message: 'Copper beech' }),
    hornbeam: i18n._({ id: 'node.hedge.species.hornbeam', message: 'Hornbeam' }),
    leylandii: i18n._({ id: 'node.hedge.species.leylandii', message: 'Leylandii' }),
  }
  const species = hedgeSpeciesOf(node)
  const options = [
    ...(species
      ? []
      : [{ label: i18n._({ id: 'node.hedge.species.custom', message: 'Custom' }), value: CUSTOM }]),
    ...(Object.keys(HEDGE_SPECIES) as HedgeSpecies[]).map((name) => ({
      label: names[name],
      value: name as string,
    })),
  ]
  return (
    <SelectControl
      label={i18n._({ id: 'node.hedge.species.label', message: 'Species' })}
      onChange={(next: string) => {
        if (next !== CUSTOM) onUpdate({ ...HEDGE_SPECIES[next as HedgeSpecies] })
      }}
      options={options}
      value={species ?? CUSTOM}
    />
  )
}
