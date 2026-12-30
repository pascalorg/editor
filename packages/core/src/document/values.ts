import { placementRowEdit } from '../lib/placement-table'
import type { PlacementTable } from '../schema/nodes/element'
import type { AnyNode, AnyNodeId } from '../schema/types'
import {
  readSceneNodeField,
  writeSceneNodeField,
  writeSceneNodeFields,
} from '../store/scene-annotations'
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
    // A proxy over terrain samples still inherits Int16Array, but lacks the
    // internal slots checked by ArrayBuffer.isView. Its indices cannot freeze.
    if (value instanceof Int16Array) return value
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}
/** A fresh copy leaves out fields without a value, as saving it does.
 * In a write (`top`) such a field stays, since it removes that field. */
function settle<T>(value: T, top = false): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  if (ArrayBuffer.isView(value) || value instanceof Int16Array) return value
  const fields = value as Record<string, unknown>
  if (!top && !Array.isArray(value))
    for (const key of Object.keys(value)) if (fields[key] === undefined) delete fields[key]
  Object.freeze(value)
  for (const child of Object.values(value)) settle(child)
  return value
}
/** Point tuples are common independent writes. Own them without serializing
 * the enclosing patch. General graphs keep structured clone semantics. */
export function ownFields(value: Partial<AnyNode>): Record<string, unknown> {
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length && keys.length <= 4) {
    const points: Record<string, unknown> = {}
    for (const key of keys) {
      const point = record[key]
      if (key === '__proto__') return ownSaved(value, true) as Record<string, unknown>
      if (
        point == null ||
        typeof point === 'number' ||
        typeof point === 'string' ||
        typeof point === 'boolean'
      ) {
        points[key] = point
        continue
      }
      if (
        !Array.isArray(point) ||
        point.length !== 2 ||
        typeof point[0] !== 'number' ||
        typeof point[1] !== 'number' ||
        Object.keys(point).length !== 2
      )
        return ownSaved(value, true) as Record<string, unknown>
      points[key] = Object.freeze([point[0], point[1]])
    }
    return points
  }
  return ownSaved(value, true) as Record<string, unknown>
}
export function own<T>(value: T): T {
  return freeze(clone(value))
}
/** What the document keeps: see `settle`. */
export function ownSaved<T>(value: T, top = false): T {
  return settle(clone(value), top)
}
function clone<T>(value: T): T {
  try {
    return structuredClone(value)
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
    return copy(value) as T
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
  // Most edits retain all but a few owned fields by reference.
  for (const key of Object.keys(a)) if (!Object.hasOwn(b, key)) removeFields.push(key)
  for (const key of Object.keys(b)) {
    if (Object.is(a[key], b[key]) && Object.hasOwn(a, key)) continue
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
    } else if (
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
  const { 'source.images': images, ...fields } = data
  for (const key in fields) {
    if (fields[key] !== undefined) continue
    delete fields[key]
    remove = [...remove, key]
  }
  if (Object.hasOwn(data, 'source.images') && images === undefined)
    remove = [...remove, 'source.images']
  let result = writeSceneNodeFields(
    node as Record<string, unknown>,
    fields,
    remove.filter((field) => field !== 'source.images'),
  )
  if (!result) throw new Error('Invalid scene node fields')
  if (Object.hasOwn(data, 'source.images'))
    result = { ...result, source: { ...(result.source as object), images } }
  if (remove.includes('source.images'))
    result = writeSceneNodeField(result, 'source.images', undefined, false) ?? result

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
    // As saving does, and as every later write does.
    if (!Array.isArray(value) && (value as Record<string, unknown>)[key] === undefined) continue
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
