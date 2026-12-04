import { placementRowEdit } from '../lib/placement-table'
import type { PlacementTable } from '../schema/nodes/element'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { readSceneNodeField, writeSceneNodeField } from '../store/scene-annotations'
import type { SceneNodePatch } from '../store/use-scene'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
export const equal = areSemanticValuesEqual

/** Reuse equal serialized subtrees without changing either owned input. */
export function shareEqual<T>(previous: T, next: T): T {
  if (Object.is(previous, next)) return previous
  if (placementRowEdit(previous, next) !== undefined) return next
  if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object') return next
  if (Array.isArray(previous) !== Array.isArray(next)) return next
  if (
    !Array.isArray(next) &&
    (Object.getPrototypeOf(previous) !== Object.prototype ||
      Object.getPrototypeOf(next) !== Object.prototype)
  )
    return next
  if (Array.isArray(previous) && Array.isArray(next)) {
    let result: unknown[] = next
    let same = previous.length === next.length
    for (let i = 0; i < next.length; i++) {
      const value = shareEqual(previous[i], next[i])
      same &&= Object.is(value, previous[i])
      if (!Object.is(value, next[i])) {
        if (result === next) result = next.slice()
        result[i] = value
      }
    }
    return (same ? previous : result) as T
  }
  const before = previous as Record<string, unknown>
  const after = next as Record<string, unknown>
  const keys = Object.keys(after)
  let same = Object.keys(before).length === keys.length
  let result = after
  for (const key of keys) {
    const present = Object.hasOwn(before, key)
    const value = present ? shareEqual(before[key], after[key]) : after[key]
    same &&= present && Object.is(value, before[key])
    if (!Object.is(value, after[key])) {
      if (result === after) result = { ...after }
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
  }
  return (same ? previous : result) as T
}

export function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value) && !ArrayBuffer.isView(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}
export function own<T>(value: T): T {
  try {
    return freeze(structuredClone(value))
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'DataCloneError')) throw error
    const seen = new WeakMap<object, unknown>()
    const copy = (source: unknown): unknown => {
      if (!source || typeof source !== 'object') return source
      if (seen.has(source)) return seen.get(source)
      if (ArrayBuffer.isView(source) || source instanceof ArrayBuffer)
        return structuredClone(source)
      const result: Record<string, unknown> | unknown[] = Array.isArray(source) ? [] : {}
      seen.set(source, result)
      for (const [key, child] of Object.entries(source))
        (result as Record<string, unknown>)[key] = copy(child)
      return result
    }
    return freeze(copy(value) as T)
  }
}
export function childrenOf(node: AnyNode | undefined): readonly AnyNodeId[] {
  return node && 'children' in node && Array.isArray(node.children)
    ? (node.children as AnyNodeId[])
    : []
}
export function nodeFields(before: AnyNode, after: AnyNode): SceneNodePatch {
  const data: Record<string, unknown> = {}
  const removeFields: string[] = []
  const a = before as Record<string, unknown>
  const b = after as Record<string, unknown>
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (
      key === 'placements' &&
      Array.isArray((a[key] as PlacementTable | undefined)?.rows) &&
      Array.isArray((b[key] as PlacementTable | undefined)?.rows)
    ) {
      const beforeTable = a[key] as PlacementTable
      const afterTable = b[key] as PlacementTable
      if (beforeTable === afterTable) continue
      const unknown = new Set([...Object.keys(beforeTable), ...Object.keys(afterTable)])
      for (const field of ['rows', 'generator', 'retainedOverrides']) unknown.delete(field)
      if (
        [...unknown].some(
          (field) =>
            !equal(
              (beforeTable as Record<string, unknown>)[field],
              (afterTable as Record<string, unknown>)[field],
            ) || Object.hasOwn(beforeTable, field) !== Object.hasOwn(afterTable, field),
        )
      ) {
        data[key] = afterTable
        continue
      }
      for (const field of ['generator', 'retainedOverrides'] as const) {
        if (equal(beforeTable[field], afterTable[field])) continue
        if (!Object.hasOwn(afterTable, field)) removeFields.push(`placements.${field}`)
        else data[`placements.${field}`] = afterTable[field]
      }
      const rowEdit =
        placementRowEdit(beforeTable, afterTable) ?? placementRowEdit(afterTable, beforeTable)
      const start = rowEdit ?? 0
      const end = rowEdit === undefined ? afterTable.rows.length : rowEdit + 1
      for (let i = start; i < end; i++) {
        if (!equal(beforeTable.rows[i], afterTable.rows[i]))
          data[`placements.rows.${i}`] = afterTable.rows[i]
      }
      if (beforeTable.rows.length !== afterTable.rows.length)
        data['placements.rows.length'] = afterTable.rows.length
    } else if (!Object.hasOwn(b, key)) removeFields.push(key)
    else if (
      !Object.hasOwn(a, key) ||
      !equal(readSceneNodeField(a, key), readSceneNodeField(b, key))
    )
      data[key] = readSceneNodeField(b, key)
  }
  const imagesBefore = readSceneNodeField(a, 'source.images'),
    imagesAfter = readSceneNodeField(b, 'source.images')
  if (!equal(imagesBefore, imagesAfter)) {
    if (imagesAfter === undefined) removeFields.push('source.images')
    else data['source.images'] = imagesAfter
  }
  return { id: after.id, data: data as SceneNodePatch['data'], removeFields }
}
export function updateFields(
  node: AnyNode,
  data: Record<string, unknown>,
  remove: readonly string[],
): AnyNode {
  let result = { ...node } as Record<string, unknown>
  const rowFields = Object.keys(data).filter((field) => /^placements\.rows\.\d+$/.test(field))
  const batchedRows =
    rowFields.length > 1 && node.type === 'element' && node.placements
      ? node.placements.rows.slice()
      : undefined
  for (const [field, value] of Object.entries(data)) {
    if (batchedRows && /^placements\.rows\.\d+$/.test(field)) {
      const index = Number(field.slice('placements.rows.'.length))
      if (!Number.isSafeInteger(index) || index > batchedRows.length)
        throw new Error('Invalid placement row index')
      batchedRows[index] = value as PlacementTable['rows'][number]
      continue
    }
    if (batchedRows && field === 'placements.rows.length') {
      if (!Number.isSafeInteger(value) || (value as number) < 0)
        throw new Error('Invalid placement row length')
      batchedRows.length = value as number
      continue
    }
    if (field === 'source.images') continue
    result = writeSceneNodeField(result, field, value, true) ?? result
  }
  if (batchedRows)
    result.placements = { ...(result.placements as PlacementTable), rows: batchedRows }
  if (Object.hasOwn(data, 'source.images'))
    result.source = { ...(result.source as object), images: data['source.images'] }
  for (const field of remove)
    result = writeSceneNodeField(result, field, undefined, false) ?? result

  return result as AnyNode
}

/** Freezing a Set does not disable add/delete; expose only its read capability. */
export function readonlySet<T>(values: Iterable<T>): ReadonlySet<T> {
  const set = new Set(values)
  const result: ReadonlySet<T> = Object.freeze({
    get size() {
      return set.size
    },
    has: (value: T) => set.has(value),
    entries: () => set.entries(),
    keys: () => set.keys(),
    values: () => set.values(),
    [Symbol.iterator]: () => set[Symbol.iterator](),
    forEach: (callback: (value: T, key: T, set: ReadonlySet<T>) => void, thisArg?: unknown) => {
      set.forEach((value) => {
        callback.call(thisArg, value, value, result)
      })
    },
  })
  return result
}

/** A load owns plain data in small steps, including large placement tables and child arrays. */
export function* copyLoadValue<T>(
  value: T,
  seen = new WeakMap<object, unknown>(),
): Generator<void, T> {
  if (!value || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol')
      throw new DOMException('Snapshot contains an uncloneable value', 'DataCloneError')
    return value
  }
  if (seen.has(value)) return seen.get(value) as T
  const proto = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null)
    return freeze(structuredClone(value))
  const copy = (Array.isArray(value) ? new Array(value.length) : {}) as Record<string, unknown>
  seen.set(value, copy)
  for (const key of Object.keys(value)) {
    const child = yield* copyLoadValue((value as Record<string, unknown>)[key], seen)
    Object.defineProperty(copy, key, {
      value: child,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    yield
  }
  return Object.freeze(copy) as T
}
