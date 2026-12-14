import type { GeometryDetail, JsonValue } from './types'

export function canonical(value: JsonValue, ancestors = new Set<object>()): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Geometry hash requires finite numbers')
    return JSON.stringify(value)
  }
  if (typeof value !== 'object') throw new Error('Geometry hash requires JSON data')
  if (ancestors.has(value)) throw new Error('Geometry hash cannot contain cycles')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return `[${Array.from(value, (entry) => canonical(entry, ancestors)).join(',')}]`
    }
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      throw new Error('Geometry hash requires plain objects')
    }
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, JsonValue>)[key]!, ancestors)}`,
      )
      .join(',')}}`
  } finally {
    ancestors.delete(value)
  }
}

/**
 * Builders explicitly project vertex-affecting parameters and dependencies into `geometry`.
 * Do not pass whole nodes: placement, IDs, appearance and freshness are not shape identity.
 * Construction material belongs here only when it changes shape (e.g. a steel beam profile).
 */
export function geometryHash(input: {
  builderId: string
  builderVersion: string | number
  detail: GeometryDetail
  geometry: JsonValue
}): string {
  const serialized = canonical(input)
  // FNV-1a over UTF-16 code units, with a fixed byte order across runtimes.
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < serialized.length; i++) {
    const code = serialized.charCodeAt(i)
    hash = BigInt.asUintN(64, (hash ^ BigInt(code & 255)) * 0x100000001b3n)
    hash = BigInt.asUintN(64, (hash ^ BigInt(code >>> 8)) * 0x100000001b3n)
  }
  return `geometry-v1-${hash.toString(16).padStart(16, '0')}`
}
