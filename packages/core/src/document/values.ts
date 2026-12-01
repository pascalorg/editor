import type { AnyNode, AnyNodeId } from '../schema/types'
import { readSceneNodeField, writeSceneNodeField } from '../store/scene-annotations'
import type { SceneNodePatch } from '../store/use-scene'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
export const equal = areSemanticValuesEqual

/** Reuse equal serialized subtrees without changing either owned input. */
export function shareEqual<T>(previous: T, next: T): T {
  if (Object.is(previous, next)) return previous
  if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object') return next
  if (Array.isArray(previous) !== Array.isArray(next)) return next
  if (
    !Array.isArray(next) &&
    (Object.getPrototypeOf(previous) !== Object.prototype ||
      Object.getPrototypeOf(next) !== Object.prototype)
  )
    return next
  const before = previous as Record<string, unknown>
  const after = next as Record<string, unknown>
  const keys = Object.keys(after)
  let same = Object.keys(before).length === keys.length
  if (Array.isArray(previous) && Array.isArray(next)) same &&= previous.length === next.length
  let result = after
  for (const key of keys) {
    const present = Object.hasOwn(before, key)
    const value = present ? shareEqual(before[key], after[key]) : after[key]
    same &&= present && Object.is(value, before[key])
    if (!Object.is(value, after[key])) {
      if (result === after)
        result = (Array.isArray(next) ? next.slice() : { ...after }) as Record<string, unknown>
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
    if (!Object.hasOwn(b, key)) removeFields.push(key)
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
  for (const [field, value] of Object.entries(data)) {
    if (field === 'source.images') continue
    result = writeSceneNodeField(result, field, value, true) ?? result
  }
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
