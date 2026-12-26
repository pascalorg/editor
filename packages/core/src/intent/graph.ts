import { verticalSurfaceKinds } from '../registry/surface-host'
import { diffRegisteredNodeRecords, queryNodes } from '../runtime/node-queries'
import { mirroredEdits, nodeRecordVersion, recordBase, recordEdits } from '../runtime/record-edits'
import { ELEMENT_BASE_KINDS } from '../schema/element-base-kinds'
import { FREE_ELEMENT_CLASSES } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'
import { IntentIndexes } from './indexes'
import type { IntentReader } from './resolver'
import { settleIntent, settleIntentSteps } from './settlement'
import { boundaryChildren, hasVerticalExtent, VerticalLevelIndexes } from './vertical-levels'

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
    ids: () => Object.keys(nodes),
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

type VerticalCache = {
  nodes: Readonly<Record<string, AnyNode>>
  indexes: VerticalLevelIndexes
  version?: number
  sources?: AnyNode[]
}
const verticalCaches = new WeakMap<object, VerticalCache>()
/** The scenes last read, newest first: a closed one goes with whoever held it. */
const recentScenes: WeakRef<object>[] = []
/** Immutable boundaries update from the document's changed-id index; mutable drafts use revisions. */
export function verticalLevelIndexes(
  nodes: Readonly<Record<string, AnyNode>>,
): VerticalLevelIndexes {
  const edited = mirroredEdits(nodes)
  if (edited) return verticalLevelIndexes(edited)
  const version = nodeRecordVersion(nodes)
  const cached = verticalCaches.get(nodes)
  if (cached && version !== undefined && cached.version === version) return cached.indexes
  let indexes: VerticalLevelIndexes | undefined
  const base = recordBase(nodes)
  if (base && version !== undefined) {
    indexes = new VerticalLevelIndexes(verticalLevelIndexes(base))
    for (const id of recordEdits(nodes)!.keys()) indexes.node(base[id], nodes[id])
  }
  if (!indexes && !cached && version !== undefined) {
    for (const scene of recentScenes) {
      const previous = verticalCaches.get(scene.deref()!)
      if (!previous) continue
      const changed =
        recordEdits(nodes, previous.nodes)?.keys() ??
        diffRegisteredNodeRecords(previous.nodes, nodes)
      if (!changed) continue
      indexes = new VerticalLevelIndexes(previous.indexes)
      for (const id of changed) indexes.node(previous.nodes[id], nodes[id])
      break
    }
  }
  let sources: AnyNode[] | undefined
  if (!indexes) {
    const retained = indexesByNodes.get(nodes)
    if (retained && !cached && version !== undefined)
      indexes = new VerticalLevelIndexes(retained.vertical)
    else {
      const { local, global } = verticalSurfaceKinds()
      sources = queryNodes(nodes, {
        type: [
          'element',
          ...FREE_ELEMENT_CLASSES,
          'floor-opening',
          ...local,
          ...Object.keys(ELEMENT_BASE_KINDS),
        ],
      })
      if (sources.some(hasVerticalExtent)) sources.push(...queryNodes(nodes, { type: global }))
      if (
        cached?.sources &&
        sources.length === cached.sources.length &&
        sources.every((n, i) => n === cached.sources![i])
      )
        return cached.indexes
      indexes = new VerticalLevelIndexes(cached?.indexes)
      const before = new Map(cached?.sources?.map((n) => [n.id, n]))
      for (const node of sources) {
        if (before.get(node.id) !== node) indexes.node(before.get(node.id), node)
        before.delete(node.id)
      }
      for (const node of before.values()) indexes.node(node, undefined)
    }
  }
  indexes.flush(nodes)
  const next = { nodes, indexes, version, sources }
  verticalCaches.set(nodes, next)
  if (version !== undefined) {
    recentScenes.unshift(new WeakRef(nodes))
    if (recentScenes.length > 8) recentScenes.pop()
  }
  return indexes
}
export function levelBoundaries(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
): AnyNode[] {
  return boundaryChildren(nodes, levelId, verticalLevelIndexes(nodes))
}
export function boundsLevel(
  nodes: Readonly<Record<string, AnyNode>>,
  node: AnyNode,
  levelId: string,
): boolean {
  return (
    node.parentId === levelId ||
    !!verticalLevelIndexes(nodes).boundingLevels.get(levelId)?.has(node.id)
  )
}

/** Physical presence through a crossing host; plan-only display lists never affect picking. */
export function nodeCrossesLevel(
  node: AnyNode,
  levelId: string,
  nodes: Record<string, AnyNode>,
): boolean {
  const crossed = verticalLevelIndexes(nodes).crossedLevels.get(levelId)
  if (!crossed?.size) return false
  const seen = new Set<string>()
  let current: AnyNode | undefined = node
  while (current && !seen.has(current.id)) {
    if (crossed.has(current.id)) return true
    seen.add(current.id)
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return false
}
