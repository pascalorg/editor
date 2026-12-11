import type { ParamPresetOption } from './types'

const NUMERIC_EPSILON = 1e-6

function presetValuesMatch(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true
  if (typeof actual === 'number' && typeof expected === 'number') {
    if (Number.isFinite(actual) && Number.isFinite(expected)) {
      return Math.abs(actual - expected) <= NUMERIC_EPSILON
    }
    return false
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) return false
    for (let i = 0; i < actual.length; i++) {
      if (!presetValuesMatch(actual[i], expected[i])) return false
    }
    return true
  }
  return false
}

/**
 * Returns the `id` of the first preset whose `patch` fields all match the
 * supplied node (within float tolerance for numbers), or `null` when any
 * preset field differs (i.e. the node is in a "Custom" state).
 */
export function matchActivePreset<N>(
  node: N | null | undefined,
  presets: readonly ParamPresetOption<N>[],
  key?: string,
): string | null {
  if (!node) return null
  const record = node as Record<string, unknown>
  for (const preset of presets) {
    const entries = Object.entries(preset.patch as Record<string, unknown>).filter(
      ([field]) => !key || field === key,
    )
    if (entries.length === 0) continue
    let matches = true
    for (const [key, expected] of entries) {
      if (!presetValuesMatch(record[key], expected)) {
        matches = false
        break
      }
    }
    if (matches) return preset.id
  }
  return null
}
