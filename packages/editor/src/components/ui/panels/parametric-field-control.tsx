'use client'

import { type AnyNode, type ParamField, type ParamPresetOption, usePascalI18n } from '@pascal-app/core'
import { useEffect, useRef, useState } from 'react'
import { cn } from '../../../lib/utils'
import { SegmentedControl } from '../controls/segmented-control'
import { SliderControl } from '../controls/slider-control'
import { ToggleControl } from '../controls/toggle-control'
import { inspectorFieldDescriptor, inspectorOptionDescriptor } from '../../../i18n/node-messages'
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
  /** The selected node's type, for field names that differ by kind. */
  nodeKind?: string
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
  nodeKind,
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
            nodeKind={nodeKind}
            onCancel={onCancel}
            onChange={onChange}
            onCommit={onCommit}
            value={value}
          />
        </div>
        <button type="button" className="mr-3 rounded-full px-2 text-xs" onClick={resetOverride}
          title={i18n._({ id: 'editor.panels.resetParameter', message: 'Reset to type value' })}
          aria-label={i18n._({ id: 'editor.panels.resetParameter', message: 'Reset to type value' })}>●</button>
      </div>
    )
  }

  switch (field.kind) {
    case 'number': {
      const num = typeof value === 'number' ? value : (field.default ?? 0)
      const min = resolvedMinProp ?? field.min
      const max = resolvedMaxProp ?? field.max
      if (isRadianUnit(field.unit)) {
        const degStep =
          field.step !== undefined ? Number((field.step * RAD_TO_DEG).toPrecision(6)) : 1
        const precision = precisionForStep(degStep)
        const clampStored = (rad: number) => {
          let next = rad
          if (min !== undefined && next < min) next = min
          if (max !== undefined && next > max) next = max
          return next
        }
        return (
          <SliderControl
            label={i18n._(inspectorFieldDescriptor(key, nodeKind))}
            max={max !== undefined ? max * RAD_TO_DEG : undefined}
            min={min !== undefined ? min * RAD_TO_DEG : undefined}
            mixed={mixed}
            onCancel={onCancel}
            onChange={(deg) => onChange({ [key]: clampStored(deg * DEG_TO_RAD) } as Partial<AnyNode>)}
            onCommit={
              onCommit
                ? (deg) => onCommit({ [key]: clampStored(deg * DEG_TO_RAD) } as Partial<AnyNode>)
                : undefined
            }
            precision={precision}
            restoreOnCommit={!onCommit}
            step={degStep}
            unit="°"
            value={num * RAD_TO_DEG}
          />
        )
      }
      const step = field.step ?? 0.01
      const precision = precisionForStep(step)
      return (
        <SliderControl
          label={i18n._(inspectorFieldDescriptor(key, nodeKind))}
          max={max}
          min={min}
          mixed={mixed}
          onCancel={onCancel}
          onChange={(next) => onChange({ [key]: next } as Partial<AnyNode>)}
          onCommit={onCommit ? (next) => onCommit({ [key]: next } as Partial<AnyNode>) : undefined}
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
          label={i18n._(inspectorFieldDescriptor(key, nodeKind))}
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
      if (field.display === 'segmented') {
        return (
          <SegmentedControl
            mixed={mixed}
            onChange={apply}
            options={field.options.map((opt) => ({ label: i18n._(inspectorOptionDescriptor(opt)), value: opt }))}
            value={str}
          />
        )
      }
      return (
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-foreground/80 text-xs">{i18n._(inspectorFieldDescriptor(key, nodeKind))}</span>
          <select
            className="rounded-md border border-border/50 bg-black/4 dark:bg-[#2C2C2E] px-2 py-1 text-foreground text-xs focus:outline-none focus:ring-1 focus:ring-foreground/30"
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
                {i18n._(inspectorOptionDescriptor(opt))}
              </option>
            ))}
          </select>
        </div>
      )
    }

    case 'text': {
      const label = i18n._(inspectorFieldDescriptor(key, nodeKind))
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

    case 'color': {
      const str = typeof value === 'string' ? value : '#888888'
      const apply = (next: string) => {
        const patch = { [key]: next } as Partial<AnyNode>
        onChange(patch)
        onCommit?.(patch)
      }
      return (
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-foreground/80 text-xs">{i18n._(inspectorFieldDescriptor(key, nodeKind))}</span>
          <div className="flex items-center gap-2">
            <input
              className="h-6 w-8 cursor-pointer rounded border border-border/50 bg-transparent"
              onChange={(e) => apply(e.target.value)}
              type="color"
              value={str}
            />
            <input
              className="w-20 rounded-md border border-border/50 bg-black/4 dark:bg-[#2C2C2E] px-2 py-1 text-foreground text-xs focus:outline-none focus:ring-1 focus:ring-foreground/30"
              onChange={(e) => apply(e.target.value)}
              type="text"
              value={mixed ? i18n._({ id: 'editor.panels.mixed', message: 'Mixed' }) : str}
            />
          </div>
        </div>
      )
    }

    case 'vec3': {
      const v =
        Array.isArray(value) && value.length >= 3
          ? (value as [number, number, number])
          : ([0, 0, 0] as [number, number, number])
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
              updated[index] = next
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
                precision={2}
                restoreOnCommit={!onCommit}
                step={0.05}
                unit="m"
                value={axisValue}
              />
            )
          })}
        </>
      )
    }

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
  const groupLabel = i18n._(inspectorFieldDescriptor(key))
  const hasRichContent =
    presets.some((preset) => preset.thumbnail !== undefined || preset.detail !== undefined)
  const activeIndex = mixed || activeId === null ? -1 : presets.findIndex((p) => p.id === activeId)
  const focusableIndex = activeIndex >= 0 ? activeIndex : 0

  const activate = (preset: ParamPresetOption<AnyNode>) => {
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
          presets.length === 3 && !hasRichContent ? 'grid-cols-3' : 'grid-cols-2',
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
          const thumbnail = preset.thumbnail?.(isSelected)

          return (
            <button
              aria-checked={isSelected}
              className={cn(
                'flex flex-col items-start gap-0.5 rounded-full border px-2.5 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-foreground/40',
                hasRichContent ? 'min-h-14' : 'min-h-10 justify-center',
                isSelected
                  ? 'border-orange-400/60 bg-orange-400/10 text-foreground'
                  : 'border-border/50 bg-black/4 text-muted-foreground hover:bg-black/8 hover:text-foreground dark:bg-[#2C2C2E] dark:hover:bg-[#3e3e3e]',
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
              type="button"
            >
              <span className="flex items-center gap-1.5 font-medium">
                {thumbnail !== undefined && thumbnail !== null && (
                  <span aria-hidden="true" className="shrink-0">
                    {thumbnail}
                  </span>
                )}
                <span className="min-w-0 break-words">{label}</span>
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
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const submit = () => {
    if (draft !== value) onSubmit(draft)
  }
  return (
    <div className="flex items-center justify-between gap-2 px-3 py-2">
      <span className="text-foreground/80 text-xs">{label}</span>
      <input
        aria-label={label}
        className="w-36 rounded-md border border-border/50 bg-black/4 dark:bg-[#2C2C2E] px-2 py-1 text-foreground text-xs focus:outline-none focus:ring-1 focus:ring-foreground/30"
        onBlur={submit}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') setDraft(value)
        }}
        type="text"
        value={draft}
      />
    </div>
  )
}
