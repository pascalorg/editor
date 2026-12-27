'use client'

import { useRef, useState } from 'react'
import { cn } from '../../../lib/utils'
import { SliderControl, type SliderControlProps } from './slider-control'

export type MetricControlProps = SliderControlProps & {
  'aria-label'?: string
}

/** Public plugin-contract wrapper over `SliderControl`. */
export function MetricControl({
  'aria-label': ariaLabelAttr,
  ariaLabel,
  precision = 2,
  ...props
}: MetricControlProps) {
  return <SliderControl {...props} ariaLabel={ariaLabel ?? ariaLabelAttr} precision={precision} />
}

export interface SliderProps {
  value?: number[]
  defaultValue?: number[]
  onValueChange?: (value: number[]) => void
  onValueCommit?: (value: number[]) => void
  min?: number
  max?: number
  step?: number
  disabled?: boolean
  className?: string
  label?: React.ReactNode
  ariaLabel?: string
  'aria-label'?: string
  unit?: string
  precision?: number
}

/** Public plugin-contract wrapper mapping Radix-style array-value `Slider` props to `SliderControl`. */
export function Slider({
  value,
  defaultValue,
  onValueChange,
  onValueCommit,
  min = 0,
  max = 100,
  step = 1,
  disabled = false,
  className,
  label,
  ariaLabel,
  'aria-label': ariaLabelAttr,
  unit,
  precision,
}: SliderProps) {
  const isControlled = value !== undefined
  const [uncontrolled, setUncontrolled] = useState(() => defaultValue?.[0] ?? min)
  const dragOriginRef = useRef<number | null>(null)
  const resolvedAriaLabel = ariaLabel ?? ariaLabelAttr
  const current = isControlled ? (value[0] ?? min) : uncontrolled
  return (
    <SliderControl
      ariaLabel={resolvedAriaLabel}
      className={disabled ? cn('pointer-events-none opacity-50', className) : className}
      label={label ?? ''}
      max={max}
      min={min}
      onCancel={() => {
        if (!isControlled && dragOriginRef.current !== null) {
          setUncontrolled(dragOriginRef.current)
        }
        dragOriginRef.current = null
      }}
      onChange={(next) => {
        if (disabled) return
        if (!isControlled) setUncontrolled(next)
        onValueChange?.([next])
      }}
      onCommit={
        onValueCommit
          ? (next) => {
              dragOriginRef.current = null
              if (disabled) return
              if (!isControlled) setUncontrolled(next)
              onValueCommit([next])
            }
          : undefined
      }
      onDragStart={() => {
        dragOriginRef.current = current
      }}
      precision={precision}
      restoreOnCommit={false}
      step={step}
      unit={unit}
      value={current}
    />
  )
}
