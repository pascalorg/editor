'use client'

import {
  HEDGE_LIMITS,
  type HedgeNode,
  hedgeLeafDirectionOf,
  hedgePlantOf,
  usePascalI18n,
} from '@pascal-app/core'
import { SliderControl } from '@pascal-app/editor'

/**
 * Which way a hedge's sprigs point: how far they stand out toward level, how strongly they turn up
 * and how far they stray at random. Each slider starts at the plant's own, and moving it stores the
 * hedge's own; choosing another plant clears them back to that plant's.
 */
export function HedgeLeafDirectionControl({
  node,
  onUpdate,
}: {
  node: HedgeNode
  onUpdate: (patch: Partial<HedgeNode>) => void
}) {
  const i18n = usePascalI18n()
  const { leafTilt, leafLean, leafWander } = hedgeLeafDirectionOf(hedgePlantOf(node.species), node)
  const slider = (
    key: 'leafTilt' | 'leafLean' | 'leafWander',
    label: string,
    value: number,
    min: number,
    max: number,
  ) => (
    <SliderControl
      key={key}
      label={label}
      max={max}
      min={min}
      onChange={(next) => onUpdate({ [key]: next })}
      precision={2}
      restoreOnCommit
      step={0.05}
      value={value}
    />
  )
  return (
    <>
      {slider(
        'leafTilt',
        i18n._({ id: 'node.hedge.leafTilt', message: 'Leaf tilt' }),
        leafTilt,
        0,
        HEDGE_LIMITS.maxLeafTilt,
      )}
      {slider(
        'leafLean',
        i18n._({ id: 'node.hedge.leafLean', message: 'Leaf lean' }),
        leafLean,
        HEDGE_LIMITS.minLeafLean,
        HEDGE_LIMITS.maxLeafLean,
      )}
      {slider(
        'leafWander',
        i18n._({ id: 'node.hedge.leafWander', message: 'Leaf spread' }),
        leafWander,
        0,
        HEDGE_LIMITS.maxLeafWander,
      )}
    </>
  )
}
