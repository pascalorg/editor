import type { AnyNode } from '@pascal-app/core'

function encodeNumericField(value: unknown): string {
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.join(',')
  return ''
}

function encodeSlots(slots: unknown): string {
  if (!slots || typeof slots !== 'object') return ''
  const entries = Object.entries(slots as Record<string, unknown>)
  if (entries.length === 0) return ''
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  let out = ''
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) out += ','
    out += `${entries[i]![0]}=${String(entries[i]![1] ?? '')}`
  }
  return out
}

function encodeMaterialField(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `${String(record.preset ?? '')}:${String(record.color ?? '')}:${String(record.roughness ?? '')}:${String(record.metalness ?? '')}:${String(record.opacity ?? '')}`
  }
  return ''
}

/** Transform, visibility and material-slot signature of a node, as its batch copy shows it. */
export function nodeBatchState(node: AnyNode | undefined): string {
  if (!node) return ''
  const record = node as Record<string, unknown>
  return [
    node.parentId ?? '',
    node.visible !== false ? '1' : '0',
    encodeNumericField(record.position),
    encodeNumericField(record.rotation),
    encodeNumericField(record.scale),
    encodeSlots(record.slots),
    encodeMaterialField(record.material),
    encodeMaterialField(record.materialPreset),
    encodeMaterialField(record.color),
  ].join('|')
}
