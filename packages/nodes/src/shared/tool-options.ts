import type { ToolOption } from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'

type Text = ToolOption['label']

export function updateToolDefaults(kind: string, patch: Record<string, unknown>): void {
  const editor = useEditor.getState()
  editor.setToolDefaults(kind, { ...editor.toolDefaults[kind], ...patch })
}

export function choice(
  kind: string,
  key: string,
  label: Text,
  values: readonly [string, Text, string?][],
  fallback: string,
): ToolOption {
  return {
    id: key,
    label,
    choices: values.map(([value, label, description]) => ({ value, label, description })),
    subscribe: useEditor.subscribe,
    value: () => String(useEditor.getState().toolDefaults[kind]?.[key] ?? fallback),
    set: (value) => updateToolDefaults(kind, { [key]: value }),
  }
}

export function number(
  kind: string,
  key: string,
  label: Text,
  fallback: number,
  input: NonNullable<ToolOption['input']>,
): ToolOption {
  return {
    ...choice(kind, key, label, [], String(fallback)),
    input,
    value: () => {
      const stored = useEditor.getState().toolDefaults[kind]?.[key]
      return typeof stored === 'number' && input.unit === 'in'
        ? String(Number((stored / 0.0254).toPrecision(12)))
        : String(stored ?? fallback)
    },
    set: (value) => {
      const next = Number(value)
      if (
        !Number.isFinite(next) ||
        (input.min !== undefined && next < input.min) ||
        (input.max !== undefined && next > input.max)
      )
        return
      updateToolDefaults(kind, { [key]: input.unit === 'in' ? next * 0.0254 : next })
    },
  }
}
