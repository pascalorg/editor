import type { AnyNode } from '../schema/types'
import { IntentIndexes } from './indexes'
import type { IntentReader } from './resolver'
import { settleIntent, settleIntentSteps } from './settlement'

export const intentIndexDiagnostics = { hydratedNodes: 0 }
const indexesByNodes = new WeakMap<object, IntentIndexes>()
export function retainIntentIndexes(nodes: object, indexes: IntentIndexes): void {
  indexesByNodes.set(nodes, new IntentIndexes(indexes))
}
function* hydrate(nodes: Readonly<Record<string, unknown>>): Generator<void, IntentIndexes> {
  const retained = indexesByNodes.get(nodes)
  if (retained) return retained
  const indexes = new IntentIndexes()
  for (const id in nodes) {
    intentIndexDiagnostics.hydratedNodes++
    indexes.node(undefined, nodes[id] as AnyNode)
    yield
  }
  indexesByNodes.set(nodes, indexes)
  return indexes
}
function reader(
  nodes: Readonly<Record<string, unknown>>,
  indexes: IntentIndexes,
  previous?: Readonly<Record<string, unknown>>,
): IntentReader {
  return {
    get: (id) => nodes[id] as AnyNode | undefined,
    ...(previous ? { previous: (id: string) => previous[id] as AnyNode | undefined } : {}),
    byKind: (kind) => [...(indexes.datums.get(kind) ?? [])].map((id) => nodes[id] as AnyNode),
    followers: (key) => indexes.followers.get(key) ?? [],
  }
}
export function intentReader(
  nodes: Readonly<Record<string, unknown>>,
  previous?: Readonly<Record<string, unknown>>,
): IntentReader {
  const work = hydrate(nodes)
  let step = work.next()
  while (!step.done) step = work.next()
  return reader(nodes, step.value, previous)
}

/** Immutable document adapter: inherit the index and update only the supplied commit records. */
export function settleIntentGraph<T extends Record<string, unknown>>(
  previous: T,
  nodes: T,
  changed: Iterable<string>,
): { nodes: T; patches: ReturnType<typeof settleIntent> } {
  const work = hydrate(previous)
  let step = work.next()
  while (!step.done) step = work.next()
  const indexes = new IntentIndexes(step.value)
  const ids = new Set(changed)
  for (const id of ids)
    indexes.node(previous[id] as AnyNode | undefined, nodes[id] as AnyNode | undefined)
  const patches = indexes.bound.size ? settleIntent(reader(nodes, indexes, previous), ids) : []
  const result = patches.length ? { ...nodes } : nodes
  for (const patch of patches) {
    const before = result[patch.id] as AnyNode
    const after = { ...before, ...patch.data } as AnyNode
    for (const field of patch.removeFields ?? [])
      delete (after as unknown as Record<string, unknown>)[field]
    result[patch.id as keyof T] = after as T[keyof T]
    indexes.node(before, after)
  }
  indexesByNodes.set(result, indexes)
  return { nodes: result, patches }
}
export function* resolveAllSteps<T extends Record<string, unknown>>(
  nodes: T,
  onDrift?: (id: string) => void,
): Generator<void, T> {
  const indexes = yield* hydrate(nodes)
  if (!indexes.bound.size) return nodes
  const patches = yield* settleIntentSteps(reader(nodes, indexes), indexes.bound)
  if (!patches.length) return nodes
  const result = { ...nodes }
  for (const patch of patches) {
    onDrift?.(patch.id)
    const before = result[patch.id] as AnyNode
    const node = { ...before, ...patch.data } as AnyNode
    for (const field of patch.removeFields ?? [])
      delete (node as unknown as Record<string, unknown>)[field]
    result[patch.id as keyof T] = node as T[keyof T]
    yield
  }
  indexesByNodes.set(result, indexes)
  return result
}
export function resolveAll<T extends Record<string, unknown>>(nodes: T): T {
  const steps = resolveAllSteps(nodes)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}
