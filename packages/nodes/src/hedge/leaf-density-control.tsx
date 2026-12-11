'use client'

import { HEDGE_LIMITS, type HedgeNode, usePascalI18n } from '@pascal-app/core'
import { SliderControl } from '@pascal-app/editor'

/**
 * How thickly a hedge is leaved, over its plant's own count: 1 its own. Kept when the plant
 * changes, since it is relative to whichever plant it is grown from.
 */
export function HedgeLeafDensityControl({
  node,
  onUpdate,
}: {
  node: HedgeNode
  onUpdate: (patch: Partial<HedgeNode>) => void
}) {
  const i18n = usePascalI18n()
  return (
    <SliderControl
      label={i18n._({ id: 'node.hedge.leafDensity', message: 'Leaf density' })}
      max={HEDGE_LIMITS.maxLeafDensity}
      min={HEDGE_LIMITS.minLeafDensity}
      onChange={(next) => onUpdate({ leafDensity: next })}
      precision={2}
      restoreOnCommit
      step={0.05}
      value={node.leafDensity ?? 1}
    />
  )
}
