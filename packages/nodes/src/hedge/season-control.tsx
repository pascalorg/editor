'use client'

import {
  HEDGE_SEASONS,
  type HedgeNode,
  type HedgeSeason,
  hedgePlantOf,
  hedgeSeasonLeafColor,
  usePascalI18n,
} from '@pascal-app/core'
import { SelectControl } from '@pascal-app/editor'

/**
 * Picks the season a hedge is shown in. Choosing one also writes the leaf colour its plant shows
 * then, which stays editable, and lets the body follow the leaves again, so the leaf colour picker
 * always shows what the hedge is drawn in.
 */
export function HedgeSeasonControl({
  node,
  onUpdate,
}: {
  node: HedgeNode
  onUpdate: (patch: Partial<HedgeNode>) => void
}) {
  const i18n = usePascalI18n()
  const names: Record<HedgeSeason, string> = {
    spring: i18n._({ id: 'node.hedge.season.spring', message: 'Spring' }),
    summer: i18n._({ id: 'node.hedge.season.summer', message: 'Summer' }),
    autumn: i18n._({ id: 'node.hedge.season.autumn', message: 'Autumn' }),
    winter: i18n._({ id: 'node.hedge.season.winter', message: 'Winter' }),
  }
  const season = node.season ?? 'summer'
  return (
    <SelectControl
      label={i18n._({ id: 'node.hedge.season.label', message: 'Season' })}
      onChange={(next: string) => {
        const picked = next as HedgeSeason
        if (picked === season) return
        onUpdate({
          season: picked,
          leafColor: hedgeSeasonLeafColor(hedgePlantOf(node.species), picked),
          bodyColor: undefined,
        })
      }}
      options={HEDGE_SEASONS.map((name) => ({ label: names[name], value: name as string }))}
      value={season}
    />
  )
}
