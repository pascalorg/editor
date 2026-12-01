import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneNodePatch } from '../store/use-scene'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
export const equal = areSemanticValuesEqual

export function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value) && !ArrayBuffer.isView(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}
export function own<T>(value: T): T {
  return freeze(structuredClone(value))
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
    else if (!Object.hasOwn(a, key) || !equal(a[key], b[key])) data[key] = b[key]
  }
  return { id: after.id, data: data as SceneNodePatch['data'], removeFields }
}
export function updateFields(
  node: AnyNode,
  data: Record<string, unknown>,
  remove: readonly string[],
): AnyNode {
  const result = { ...node, ...data } as Record<string, unknown>
  // Retain the legacy patch's explicit image-annotation path.
  if (Object.hasOwn(data, 'source.images')) {
    result.source = {
      ...(result.source as object),
      images: data['source.images'],
    }
    delete result['source.images']
  }
  for (const field of remove) {
    if (field === 'source.images' && result.source && typeof result.source === 'object') {
      const source = { ...(result.source as Record<string, unknown>) }
      delete source.images
      result.source = source
    } else if (field !== 'source.images') delete result[field]
  }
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
