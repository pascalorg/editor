/** Copy-on-write records for legacy action planners. Reads retain the original boundary. */
const edits = new WeakMap<object, Map<string, unknown>>()
export function editRecord<T>(base: Record<string, T>): Record<string, T> {
  const changes = new Map<string, T | undefined>()
  const read = (key: string) => (changes.has(key) ? changes.get(key) : base[key])
  const result = new Proxy({} as Record<string, T>, {
    get: (_, key) => (typeof key === 'string' ? read(key) : undefined),
    has: (_, key) => typeof key === 'string' && read(key) !== undefined,
    ownKeys: () =>
      [...new Set([...Object.keys(base), ...changes.keys()])].filter(
        (key) => read(key) !== undefined,
      ),
    getOwnPropertyDescriptor: (_, key) =>
      typeof key === 'string' && read(key) !== undefined
        ? { configurable: true, enumerable: true, writable: true, value: read(key) }
        : undefined,
    set: (_, key, value) => {
      changes.set(String(key), value)
      return true
    },
    deleteProperty: (_, key) => {
      changes.set(String(key), undefined)
      return true
    },
  })
  edits.set(result, changes)
  return result
}
export function recordEdits(record: object): ReadonlyMap<string, unknown> | undefined {
  return edits.get(record)
}
