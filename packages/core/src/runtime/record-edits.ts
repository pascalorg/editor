import type { AnyNode } from '../schema/types'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { matchesNodePredicate } from './dependencies'
import {
  diffRegisteredNodeRecords,
  isImmutableNodeRecord,
  nodeQueryOrder,
  queryNodes,
  registerNodeQueries,
} from './node-queries'

/** Copy-on-write records for legacy action planners. Reads retain the original boundary. */
const edits = new WeakMap<object, Map<string, unknown>>()
const bases = new WeakMap<object, object>()
const versions = new WeakMap<object, { value: number }>()

/**
 * Whether `record` is backed by an immutable document node view (directly or through
 * `editRecord` copy-on-write wrappers). Nodes read untouched from such records are
 * deeply frozen by the document layer, whereas plain mutable records can be edited in place.
 */
export function hasImmutableNodeBase(record: object): boolean {
  let current: object | undefined = record
  while (current) {
    if (isImmutableNodeRecord(current)) return true
    current = bases.get(current)
  }
  return false
}

/**
 * Monotonic version for records whose mutations are tracked (immutable document views return 0;
 * copy-on-write `editRecord` proxies backed by an immutable view increment on every write).
 * Returns `undefined` for plain mutable records whose entries callers may overwrite in place.
 */
export function nodeRecordVersion(record: object): number | undefined {
  if (!hasImmutableNodeBase(record)) return undefined
  const version = versions.get(record)
  return version ? version.value : 0
}

/**
 * Node ids that may differ between `before` and `after`, without enumerating immutable document
 * views or copy-on-write drafts. Falls back to key union for plain records.
 */
export function changedNodeKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Iterable<string> {
  if (before === after) return []
  const forward = recordEdits(after, before)
  if (forward) return forward.keys()
  const backward = recordEdits(before, after)
  if (backward) return backward.keys()
  const diff = diffRegisteredNodeRecords(before, after)
  if (diff) return diff
  const keys = new Set<string>()
  for (const id in after) if (after[id] !== before[id]) keys.add(id)
  for (const id in before) if (!(id in after)) keys.add(id)
  return keys
}

export function editRecord<T>(base: Record<string, T>): Record<string, T> {
  const changes = new Map<string, T | undefined>()
  const version = { value: 0 }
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
      version.value += 1
      return true
    },
    deleteProperty: (_, key) => {
      changes.set(String(key), undefined)
      version.value += 1
      return true
    },
  })
  registerNodeQueries(
    result,
    (where) => {
      const found = queryNodes(base as Record<string, AnyNode>, where)
      if (changes.size === 0) return found
      const kinds = Array.isArray(where.type) ? new Set<string>(where.type) : undefined
      const ids = new Set<string>()
      const kept: AnyNode[] = []
      for (const node of found) {
        ids.add(node.id)
        const next = changes.has(node.id) ? (changes.get(node.id) as AnyNode | undefined) : node
        if (next && matchesNodePredicate(next, where, kinds)) kept.push(next)
      }
      let addedExisting = false
      for (const [id, value] of changes) {
        if (
          !ids.has(id) &&
          value &&
          matchesNodePredicate(value as unknown as AnyNode, where, kinds)
        ) {
          kept.push(value as unknown as AnyNode)
          if (nodeQueryOrder(base, id) !== undefined) addedExisting = true
        }
      }
      if (!addedExisting) return kept
      const orders = new Map<string, number>()
      for (const node of kept) orders.set(node.id, nodeQueryOrder(base, node.id) ?? Infinity)
      return kept.sort((a, b) => orders.get(a.id)! - orders.get(b.id)!)
    },
    (id) => nodeQueryOrder(base, id),
  )
  bases.set(result, base)
  edits.set(result, changes)
  versions.set(result, version)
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

const mirrored = new WeakMap<object, Record<string, AnyNode>>()
/** `record`, a plain copy, is written along with the overlay `source` until this is released. */
export function mirrorEdits(record: Record<string, AnyNode>, source: Record<string, AnyNode>) {
  const release = registerNodeQueries(record, (where) => queryNodes(source, where))
  mirrored.set(record, source)
  return () => {
    release()
    mirrored.delete(record)
  }
}
/** The overlay a plain copy is written along with: it knows its own edits, the copy does not. */
export function mirroredEdits(record: Readonly<Record<string, AnyNode>>) {
  return mirrored.get(record)
}

/** The immediate source of a sparse overlay, for incremental derived indexes. */
export function recordBase<T extends object>(record: T): T | undefined {
  return bases.get(record) as T | undefined
}

/** Only a node's child list changed: its children's own changes are what passes react to. */
export function onlyChildListChanged(previous: AnyNode | undefined, next: AnyNode | undefined) {
  if (!(previous && next)) return false
  const a = previous as Record<string, unknown>
  const b = next as Record<string, unknown>
  for (const key in b)
    if (key !== 'children' && !areSemanticValuesEqual(a[key], b[key])) return false
  for (const key in a) if (key !== 'children' && !(key in b)) return false
  return true
}
