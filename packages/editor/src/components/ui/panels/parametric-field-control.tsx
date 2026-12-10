'use client'

import { usePascalI18n } from '@pascal-app/core'
import { useEffect, useState } from 'react'
import type { AnyNode, ParamField } from '@pascal-app/core'
import { SegmentedControl } from '../controls/segmented-control'
import { SliderControl } from '../controls/slider-control'
import { ToggleControl } from '../controls/toggle-control'
import { inspectorFieldDescriptor, inspectorOptionDescriptor } from '../../../i18n/node-messages'
import { precisionForStep } from './parametric-field-utils'

interface ParametricFieldControlProps {
  field: ParamField<AnyNode>
  value: unknown
  mixed?: boolean
  onChange: (patch: Partial<AnyNode>) => void
  onCommit?: (patch: Partial<AnyNode>) => void
  /** A slider gesture or typed value was abandoned; the caller drops its preview. */
  onCancel?: () => void
  /** The selected node's type, for field names that differ by kind. */
  nodeKind?: string
}

export function ParametricFieldControl({
  field,
  value,
  mixed = false,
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
          <ParametricFieldControl field={plain as ParamField<AnyNode>} value={value} mixed={mixed} onChange={onChange} onCommit={onCommit} onCancel={onCancel} nodeKind={nodeKind} />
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
      const step = field.step ?? 0.01
      const precision = precisionForStep(step)
      return (
        <SliderControl
          label={i18n._(inspectorFieldDescriptor(key, nodeKind))}
          max={field.max}
          min={field.min}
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

    default:
      return null
  }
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
