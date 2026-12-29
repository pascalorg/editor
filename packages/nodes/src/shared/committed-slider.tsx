'use client'

import { SliderControl } from '@pascal-app/editor'
import { useEffect, useState } from 'react'

/** A number whose edit is planned whole: it slides here alone, and is handed over once, let go. */
export function CommittedSlider({
  label,
  value,
  onCommit,
  unit = 'm',
  min,
  step = 0.05,
}: {
  label: string
  value: number
  onCommit: (value: number) => void
  unit?: string
  min?: number
  step?: number
}) {
  const [shown, setShown] = useState(value)
  useEffect(() => setShown(value), [value])
  return (
    <SliderControl
      label={label}
      min={min}
      onCancel={() => setShown(value)}
      onChange={setShown}
      onCommit={(next) => {
        // A refused edit leaves the node, and so `value`, as it was.
        setShown(value)
        if (next !== value) onCommit(next)
      }}
      precision={2}
      step={step}
      unit={unit}
      value={shown}
    />
  )
}
