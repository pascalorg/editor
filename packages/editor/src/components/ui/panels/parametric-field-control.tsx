'use client'

import { type AnyNode, type ParamField, type ParamPresetOption, usePascalI18n } from '@pascal-app/core'
import { Box } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { cn } from '../../../lib/utils'
import { SegmentedControl } from '../controls/segmented-control'
import { SliderControl } from '../controls/slider-control'
import { ToggleControl } from '../controls/toggle-control'
import { inspectorFieldLabel, inspectorOptionDescriptor, inspectorText } from '../../../i18n/node-messages'
import { ParametricListField } from './parametric-list-field'
import { precisionForStep } from './parametric-field-utils'

interface ParametricFieldControlProps {
  field: ParamField<AnyNode>
  value: unknown
  mixed?: boolean
  /** Resolved numeric lower bound (overrides static `field.min` when `field.bounds` provides one). */
  min?: number
  /** Resolved numeric upper bound (overrides static `field.max` when `field.bounds` provides one). */
  max?: number
  onChange: (patch: Partial<AnyNode>) => void
  onCommit?: (patch: Partial<AnyNode>) => void
  /** A slider gesture or typed value was abandoned; the caller drops its preview. */
  onCancel?: () => void
  /** A slider is pressed. */
  onDragStart?: () => void
}

const RAD_TO_DEG = 180 / Math.PI
const DEG_TO_RAD = Math.PI / 180

function isRadianUnit(unit: string | undefined): boolean {
  return unit === 'rad' || unit === 'radians'
}

export function ParametricFieldControl({
  field,
  value,
  mixed = false,
  min: resolvedMinProp,
  max: resolvedMaxProp,
  onChange,
  onCommit,
  onCancel,
  onDragStart,
}: ParametricFieldControlProps) {
  const i18n = usePascalI18n()
  const key = String(field.key)

  if (field.overridden && field.resetOverride) {
    const { overridden: _overridden, resetOverride, ...plain } = field
    return (
      <div className="flex items-center">
        <div className="min-w-0 flex-1">
          <ParametricFieldControl
            field={plain as ParamField<AnyNode>}
            max={resolvedMaxProp}
            min={resolvedMinProp}
            mixed={mixed}
            onCancel={onCancel}
            onChange={onChange}
            onCommit={onCommit}
            onDragStart={onDragStart}
            value={value}
          />
        </div>
        <button type="button" className="mr-3 rounded-full px-2 text-xs" onClick={resetOverride}
          title={i18n._({ id: 'editor.panels.resetParameter', message: 'Reset to type value' })}
          aria-label={i18n._({ id: 'editor.panels.resetParameter', message: 'Reset to type value' })}>●</button>
      </div>
    )
  }

  if (field.hint !== undefined) {
    const { hint, ...plain } = field
    return (
      <>
        <ParametricFieldControl
          field={plain as ParamField<AnyNode>}
          max={resolvedMaxProp}
          min={resolvedMinProp}
          mixed={mixed}
          onCancel={onCancel}
          onChange={onChange}
          onCommit={onCommit}
          onDragStart={onDragStart}
          value={value}
        />
        <p className="px-1 text-[11px] text-muted-foreground" data-field-hint={key}>
          {inspectorText(hint, i18n)}
        </p>
      </>
    )
  }

  const label = inspectorFieldLabel(field, i18n)
  switch (field.kind) {
    case 'number': {
      const num = typeof value === 'number' ? value : (field.default ?? 0)
      const min = resolvedMinProp ?? field.min
      const max = resolvedMaxProp ?? field.max
      const inches = field.unit === 'in'
      if (isRadianUnit(field.unit) || inches) {
        const toStored = inches ? 0.0254 : DEG_TO_RAD
        const toDisplay = inches ? 1 / 0.0254 : RAD_TO_DEG
        const displayStep =
          field.step !== undefined ? Number((field.step * toDisplay).toPrecision(6)) : 1
        const precision = precisionForStep(displayStep)
        const clampStored = (stored: number) => {
          let next = stored
          if (min !== undefined && next < min) next = min
          if (max !== undefined && next > max) next = max
          return next
        }
        return (
          <SliderControl
            label={label}
            max={max !== undefined ? max * toDisplay : undefined}
            min={min !== undefined ? min * toDisplay : undefined}
            mixed={mixed}
            onCancel={onCancel}
            onChange={(display) => onChange({ [key]: clampStored(display * toStored) } as Partial<AnyNode>)}
            onCommit={
              onCommit
                ? (display) => onCommit({ [key]: clampStored(display * toStored) } as Partial<AnyNode>)
                : undefined
            }
            onDragStart={onDragStart}
            precision={precision}
            restoreOnCommit={!onCommit}
            step={displayStep}
            unit={inches ? 'in' : '°'}
            value={num * toDisplay}
          />
        )
      }
      const step = field.step ?? 0.01
      const precision = field.precision ?? precisionForStep(step)
      return (
        <SliderControl
          label={label}
          max={max}
          min={min}
          mixed={mixed}
          onCancel={onCancel}
          onChange={(next) => onChange({ [key]: next } as Partial<AnyNode>)}
          onCommit={onCommit ? (next) => onCommit({ [key]: next } as Partial<AnyNode>) : undefined}
          onDragStart={onDragStart}
          precision={precision}
          restoreOnCommit={!onCommit}
          step={step}
          unit={field.unit ?? ''}
          value={num}
        />
      )
    }

    case 'boolean': {
      const checked = !mixed && (value ?? field.default) === true
      return (
        <ToggleControl
          checked={checked}
          label={label}
          mixed={mixed}
          onChange={(next) => {
            const patch = { [key]: next } as Partial<AnyNode>
            onChange(patch)
            onCommit?.(patch)
          }}
        />
      )
    }

    case 'enum': {
      const str = typeof value === 'string' ? value : (field.options[0] ?? '')
      const apply = (next: string) => {
        const patch = { [key]: next } as Partial<AnyNode>
        onChange(patch)
        onCommit?.(patch)
      }
      const optionLabel = (option: string) =>
        inspectorText(field.optionLabels?.[option] ?? option, i18n, inspectorOptionDescriptor)
      if (field.display === 'segmented') {
        const control = (
          <SegmentedControl
            mixed={mixed}
            onChange={apply}
            options={field.options.map((opt) => ({ label: optionLabel(opt), value: opt }))}
            value={str}
          />
        )
        // A row its definition names shows the name; otherwise its options speak for it.
        return field.label === undefined ? (
          control
        ) : (
          <div aria-label={label} className="flex flex-col gap-1" role="group">
            <div className="px-1 font-medium text-[10px] text-muted-foreground/80">{label}</div>
            {control}
          </div>
        )
      }
      return (
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-foreground/80 text-xs">{label}</span>
          <select
            aria-label={label}
            className="rounded-md border border-border/50 bg-black/4 dark:bg-[#2C2C2E] px-2 py-1 text-foreground text-xs focus:outline-none focus:ring-1 focus:ring-foreground/30 disabled:opacity-50"
            disabled={!field.options.some(Boolean)}
            onChange={(e) => apply(e.target.value)}
            value={mixed ? '' : str}
          >
            {mixed && (
              <option disabled value="">
                {i18n._({ id: 'editor.panels.parametricFieldControl.mixed', message: 'Mixed' })}
              </option>
            )}
            {field.options.map((opt) => (
              <option key={opt} value={opt}>
                {optionLabel(opt)}
              </option>
            ))}
          </select>
        </div>
      )
    }

    case 'text': {
      const text = mixed
        ? i18n._({ id: 'editor.panels.mixed', message: 'Mixed' })
        : typeof value === 'string'
          ? value
          : ''
      if (field.readOnly) {
        return (
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <span className="text-foreground/80 text-xs">{label}</span>
            <span className="truncate text-foreground text-xs">{text}</span>
          </div>
        )
      }
      return (
        <TextFieldInput
          label={label}
          onSubmit={(next) => {
            const patch = { [key]: next } as Partial<AnyNode>
            onChange(patch)
            onCommit?.(patch)
          }}
          value={text}
        />
      )
    }

    case 'color':
      return (
        <ColorFieldInput
          label={label}
          mixed={mixed}
          onCancel={onCancel}
          onChange={(next) => onChange({ [key]: next } as Partial<AnyNode>)}
          onCommit={onCommit && ((next) => onCommit({ [key]: next } as Partial<AnyNode>))}
          value={typeof value === 'string' ? value : '#888888'}
        />
      )

    case 'vec3': {
      const v =
        Array.isArray(value) && value.length >= 3
          ? (value as [number, number, number])
          : ([0, 0, 0] as [number, number, number])
      const turns = isRadianUnit(field.unit)
      const shown = turns ? RAD_TO_DEG : 1
      const axes: Array<{ label: string; index: 0 | 1 | 2 }> = [
        { label: 'X', index: 0 },
        { label: 'Y', index: 1 },
        { label: 'Z', index: 2 },
      ]
      return (
        <>
          {axes.map(({ label, index }) => {
            const axisValue = v[index] ?? 0
            const apply = (next: number): Partial<AnyNode> => {
              const updated = [...v] as [number, number, number]
              updated[index] = turns ? next * DEG_TO_RAD : next
              return { [key]: updated } as Partial<AnyNode>
            }
            return (
              <SliderControl
                key={`${key}-${label}`}
                label={label}
                mixed={mixed}
                onCancel={onCancel}
                onChange={(next) => onChange(apply(next))}
                onCommit={onCommit ? (next) => onCommit(apply(next)) : undefined}
                onDragStart={onDragStart}
                precision={turns ? 1 : 2}
                restoreOnCommit={!onCommit}
                step={turns ? 1 : (field.step ?? 0.05)}
                unit={turns ? '°' : 'm'}
                value={axisValue * shown}
              />
            )
          })}
        </>
      )
    }

    case 'list':
      return <ParametricListField field={field} />

    case 'preset': {
      const activeId = typeof value === 'string' ? value : null
      return (
        <PresetFieldControl
          activeId={activeId}
          field={field}
          mixed={mixed}
          onSelect={(patch) => {
            onChange(patch)
            onCommit?.(patch)
          }}
        />
      )
    }

    default:
      return null
  }
}

/** The picture of a preset; a box where there is none, or where it does not load. */
function PresetPicture({ src }: { src: string | undefined }) {
  const [failed, setFailed] = useState<string>()
  return (
    <span
      aria-hidden="true"
      className="flex h-16 w-full items-center justify-center"
      data-preset-picture={src && src !== failed ? 'image' : 'fallback'}
    >
      {src && src !== failed ? (
        <img
          alt=""
          className="h-full w-full object-contain"
          draggable={false}
          loading="lazy"
          onError={() => setFailed(src)}
          src={src}
        />
      ) : (
        <Box className="h-7 w-7 opacity-50" />
      )}
    </span>
  )
}

function PresetFieldControl({
  activeId,
  field,
  mixed,
  onSelect,
}: {
  activeId: string | null
  field: Extract<ParamField<AnyNode>, { kind: 'preset' }>
  mixed: boolean
  onSelect: (patch: Partial<AnyNode>) => void
}) {
  const i18n = usePascalI18n()
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([])
  const presets = field.presets
  const key = String(field.key)
  const groupLabel = inspectorFieldLabel(field, i18n)
  const pictured = presets.some((preset) => preset.image !== undefined)
  const hasRichContent =
    presets.some((preset) => preset.thumbnail !== undefined || preset.detail !== undefined)
  const activeIndex = mixed || activeId === null ? -1 : presets.findIndex((p) => p.id === activeId)
  const focusableIndex = activeIndex >= 0 ? activeIndex : 0

  const activate = (preset: ParamPresetOption<AnyNode>) => {
    if (preset.unavailable !== undefined) return
    if (!mixed && activeId === preset.id) return
    onSelect(preset.patch)
  }

  const moveAndActivate = (nextIndex: number) => {
    const target = presets[nextIndex]
    if (!target) return
    buttonRefs.current[nextIndex]?.focus()
    activate(target)
  }

  return (
    <div data-preset-field={key}>
      <div
        aria-label={groupLabel}
        className={cn(
          'grid gap-1.5 px-1 pt-1',
          pictured || (presets.length === 3 && !hasRichContent) ? 'grid-cols-3' : 'grid-cols-2',
        )}
        role="radiogroup"
      >
        {presets.map((preset, index) => {
          const isSelected = !mixed && activeId === preset.id
          const label =
            typeof preset.label === 'string'
              ? i18n._(inspectorOptionDescriptor(preset.label))
              : i18n._(preset.label)
          const detailText =
            typeof preset.detail === 'function'
              ? preset.detail(i18n)
              : typeof preset.detail === 'string'
                ? preset.detail
                : preset.detail
                  ? i18n._(preset.detail)
                  : null
          const thumbnail = pictured ? undefined : preset.thumbnail?.(isSelected)

          return (
            <button
              aria-checked={isSelected}
              aria-disabled={preset.unavailable !== undefined || undefined}
              className={cn(
                'flex flex-col items-start gap-0.5 rounded-full border px-2.5 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/40',
                pictured
                  ? 'items-center rounded-xl px-1.5 py-1.5 text-center'
                  : hasRichContent
                    ? 'min-h-14'
                    : 'min-h-10 justify-center',
                isSelected
                  ? 'border-orange-400/60 bg-orange-400/10 text-foreground'
                  : 'border-border/50 bg-black/4 text-muted-foreground hover:bg-black/8 hover:text-foreground dark:bg-[#2C2C2E] dark:hover:bg-[#3e3e3e]',
                preset.unavailable !== undefined && 'cursor-not-allowed opacity-40',
              )}
              data-preset-id={preset.id}
              key={preset.id}
              onClick={() => activate(preset)}
              onKeyDown={(e) => {
                if (presets.length === 0) return
                switch (e.key) {
                  case 'ArrowRight':
                  case 'ArrowDown':
                    e.preventDefault()
                    moveAndActivate((index + 1) % presets.length)
                    break
                  case 'ArrowLeft':
                  case 'ArrowUp':
                    e.preventDefault()
                    moveAndActivate((index - 1 + presets.length) % presets.length)
                    break
                  case 'Home':
                    e.preventDefault()
                    moveAndActivate(0)
                    break
                  case 'End':
                    e.preventDefault()
                    moveAndActivate(presets.length - 1)
                    break
                  case 'Enter':
                  case ' ':
                    e.preventDefault()
                    activate(preset)
                    break
                }
              }}
              ref={(el) => {
                buttonRefs.current[index] = el
              }}
              role="radio"
              tabIndex={index === focusableIndex ? 0 : -1}
              title={
                preset.unavailable === undefined ? undefined : inspectorText(preset.unavailable, i18n)
              }
              type="button"
            >
              {pictured && <PresetPicture src={preset.image} />}
              <span
                className={cn(
                  'flex min-w-0 max-w-full items-center gap-1.5 font-medium',
                  pictured && 'w-full justify-center',
                )}
              >
                {thumbnail !== undefined && thumbnail !== null && (
                  <span aria-hidden="true" className="shrink-0">
                    {thumbnail}
                  </span>
                )}
                <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
              </span>
              {detailText && (
                <span
                  className={cn(
                    'text-[10px] tabular-nums opacity-70',
                    thumbnail !== undefined && thumbnail !== null && 'pl-[20px]',
                  )}
                >
                  {detailText}
                </span>
              )}
            </button>
          )
        })}
      </div>
      {mixed ? (
        <p className="px-1 pt-1 text-[11px] text-muted-foreground" data-preset-status="mixed">
          {i18n._({ id: 'editor.panels.mixed', message: 'Mixed' })}
        </p>
      ) : activeId === null ? (
        <p className="px-1 pt-1 text-[11px] text-muted-foreground" data-preset-status="custom">
          {i18n._({ id: 'editor.panels.parametricFieldControl.custom', message: 'Custom' })}
        </p>
      ) : null}
    </div>
  )
}

// Edits locally and submits once on Enter or blur, so one rename is one commit.
function TextFieldInput({
  label,
  onSubmit,
  value,
}: {
  label: string
  onSubmit: (next: string) => void
  value: string
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-3 py-2">
      <span className="text-foreground/80 text-xs">{label}</span>
      <DraftInput className="w-36" label={label} onSubmit={onSubmit} value={value} />
    </div>
  )
}

function DraftInput({
  className,
  label,
  onSubmit,
  value,
}: {
  className: string
  label?: string
  onSubmit: (next: string) => void
  value: string
}) {
  const [draft, setDraft] = useState(value)
  const cancelled = useRef(false)
  useEffect(() => setDraft(value), [value])
  const submit = () => {
    if (cancelled.current) {
      cancelled.current = false
      return
    }
    if (draft === value) return
    onSubmit(draft)
    // An accepted edit comes back as `value`, as its owner writes it; a refused one shows it again.
    setDraft(value)
  }
  return (
    <input
      aria-label={label}
      className={cn(
        'rounded-md border border-border/50 bg-black/4 dark:bg-[#2C2C2E] px-2 py-1 text-foreground text-xs focus:outline-none focus:ring-1 focus:ring-foreground/30',
        className,
      )}
      onBlur={submit}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        if (e.key === 'Escape') {
          cancelled.current = true
          setDraft(value)
          e.currentTarget.blur()
        }
      }}
      type="text"
      value={draft}
    />
  )
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i

// The swatch previews while its picker is open and commits once as it closes (the browser's own
// `change`) or the swatch is left; Escape takes the preview back, and so does the row going away. A
// typed colour commits on Enter or blur. Without a preview route (`onCommit`), each pick is the edit.
function ColorFieldInput({
  label,
  mixed,
  onCancel,
  onChange,
  onCommit,
  value,
}: {
  label: string
  mixed: boolean
  onCancel?: () => void
  onChange: (next: string) => void
  onCommit?: (next: string) => void
  value: string
}) {
  const i18n = usePascalI18n()
  const swatch = useRef<HTMLInputElement>(null)
  const [picked, setPicked] = useState<string | null>(null)
  const shown = picked ?? value
  // Read when an event arrives: a pick and the picker closing can share one render.
  const latest = useRef<string | null>(null)
  const pick = (next: string | null) => {
    latest.current = next
    setPicked(next)
  }
  const settle = () => {
    const next = latest.current
    pick(null)
    if (next !== null) onCommit?.(next)
  }
  const settleRef = useRef(settle)
  settleRef.current = settle
  useEffect(() => {
    const input = swatch.current
    const close = () => settleRef.current()
    input?.addEventListener('change', close)
    return () => input?.removeEventListener('change', close)
  }, [])
  return (
    <div className="flex items-center justify-between px-3 py-2">
      <span className="text-foreground/80 text-xs">{label}</span>
      <div className="flex items-center gap-2">
        <input
          aria-label={label}
          className="h-6 w-8 cursor-pointer rounded border border-border/50 bg-transparent"
          onBlur={settle}
          onChange={(e) => {
            if (onCommit) pick(e.target.value)
            onChange(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || latest.current === null) return
            e.stopPropagation()
            pick(null)
            onCancel?.()
          }}
          ref={swatch}
          type="color"
          value={shown}
        />
        <DraftInput
          className="w-20"
          onSubmit={(next) => {
            if (HEX_COLOR.test(next)) (onCommit ?? onChange)(next)
          }}
          value={mixed ? i18n._({ id: 'editor.panels.mixed', message: 'Mixed' }) : shown}
        />
      </div>
    </div>
  )
}
