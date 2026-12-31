'use client'

import {
  formatNumber,
  formatVolumeLabel,
  getLinearUnitLabel,
  type MeasurementPoint,
  measurementPrismVolume,
  metersToLinearUnit,
  parseLinearMeasurementInput,
  useLocale,
  usePascalI18n,
} from '@pascal-app/core'
import type { MeasurementDraft, PickControls } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { type SyntheticEvent, useState } from 'react'

export function formatMeasurementInputValue(value: number, locale: string) {
  return formatNumber(value, { locale, max: 3 })
}

type DraftProps = { state: MeasurementDraft; height: PickControls['height'] }
const stop = (event: SyntheticEvent) => {
  event.stopPropagation()
  event.nativeEvent.stopImmediatePropagation()
}
export function ExtrusionHeight({ state, height, plan = false }: DraftProps & { plan?: boolean }) {
  const { extrusionHeight, baseNormal, points } = state
  const unit = useViewer((s) => s.unit)
  const locale = useLocale()
  const i18n = usePascalI18n()
  const formatted = extrusionHeight
    ? formatMeasurementInputValue(metersToLinearUnit(extrusionHeight, unit), locale)
    : ''
  const [editing, setEditing] = useState<string | null>(null)
  const parse = (text: string) => parseLinearMeasurementInput(text, unit, locale) ?? 0
  const value = editing !== null && parse(editing) === extrusionHeight ? editing : formatted
  const commit = () => height(extrusionHeight, true)
  const volume = measurementPrismVolume(
    points,
    baseNormal!.map((n) => n * extrusionHeight) as MeasurementPoint,
  )
  const label = i18n._({ id: 'node.measurement.extrusionHeight', message: 'Extrusion height' })
  const id = plan ? 'measurement-extrusion-height' : 'measurement-3d-extrusion-height'
  return (
    <div
      className={`flex ${plan ? 'h-full w-full' : 'w-[300px] translate-y-9'} items-center gap-1.5 rounded-md border border-border/70 bg-background/95 p-1.5 text-foreground shadow-lg`}
      data-measurement-extrusion-control
      onClick={stop}
      onPointerDown={stop}
    >
      <label className="sr-only" htmlFor={id}>
        {label}
      </label>
      <div className="relative min-w-0 flex-1">
        <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center font-medium text-muted-foreground text-xs">
          H
        </span>
        <input
          aria-label={label}
          className={`h-8 w-full rounded-md border border-border bg-background pr-7 pl-6 text-sm outline-none ${plan ? 'focus:border-cyan-400' : 'focus:border-indigo-400'}`}
          id={id}
          inputMode="decimal"
          placeholder="0"
          step="0.1"
          type="text"
          value={value}
          onBlur={() => setEditing(null)}
          onChange={(event) => {
            setEditing(event.target.value)
            height(parse(event.target.value))
          }}
          onKeyDown={(event) => {
            event.stopPropagation()
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            }
          }}
        />
        <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-muted-foreground text-xs">
          {getLinearUnitLabel(unit)}
        </span>
      </div>
      <span className="shrink-0 font-mono font-semibold text-[11px] tabular-nums text-foreground">
        V {formatVolumeLabel(volume, unit)}
      </span>
      <button
        className={`h-8 shrink-0 rounded-full px-3 font-medium text-xs disabled:cursor-not-allowed disabled:opacity-40 ${plan ? 'bg-cyan-500 text-black' : 'bg-indigo-500 text-white'}`}
        disabled={Math.abs(extrusionHeight) < 0.001}
        onClick={commit}
        type="button"
      >
        {i18n._({ id: 'node.measurement.create', message: 'Create' })}
      </button>
    </div>
  )
}
