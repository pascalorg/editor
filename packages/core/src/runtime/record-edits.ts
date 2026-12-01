import type { AnyNode } from '../schema/types'
import { matchesNodePredicate } from './dependencies'
import { nodeQueryOrder, queryNodes, registerNodeQueries } from './node-queries'

/** Copy-on-write records for legacy action planners. Reads retain the original boundary. */
const edits = new WeakMap<object, Map<string, unknown>>()
const bases = new WeakMap<object, object>()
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
  registerNodeQueries(
    result,
    (where) => {
      const found = queryNodes(base as Record<string, AnyNode>, where)
      const ids = new Set(found.map((node) => node.id as string))
      const kept = found.flatMap((node) => {
        const next = read(node.id) as AnyNode | undefined
        return next && matchesNodePredicate(next, where) ? [next] : []
      })
      for (const [id, value] of changes)
        if (!ids.has(id) && value && matchesNodePredicate(value as unknown as AnyNode, where))
          kept.push(value as unknown as AnyNode)
      return kept.sort(
        (a, b) =>
          (nodeQueryOrder(base, a.id) ?? Infinity) - (nodeQueryOrder(base, b.id) ?? Infinity),
      )
    },
    (id) => nodeQueryOrder(base, id),
  )
  bases.set(result, base)
  edits.set(result, changes)
  return result
}
export function recordEdits(
  record: object,
  expectedBase?: object,
): ReadonlyMap<string, unknown> | undefined {
  if (!expectedBase || bases.get(record) === expectedBase) return edits.get(record)
  const chain: ReadonlyMap<string, unknown>[] = []
  let current: object | undefined = record
  while (current && current !== expectedBase) {
    const changed = edits.get(current)
    if (!changed) return undefined
    chain.push(changed)
    current = bases.get(current)
  }
  if (current !== expectedBase) return undefined
  const combined = new Map<string, unknown>()
  for (const changes of chain.reverse())
    for (const [key, value] of changes) combined.set(key, value)
  return combined
}
