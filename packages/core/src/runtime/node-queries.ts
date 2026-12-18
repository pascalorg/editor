import type { SceneNodes } from '../agent-operations/types'
import type { AnyNode, Collection } from '../schema'
import {
  type CollectionPredicate,
  matchesCollectionPredicate,
  matchesNodePredicate,
  type NodePredicate,
} from './dependencies'
import { readerOf } from './reader'

const indexedQueries = new WeakMap<
  object,
  {
    query: (where: NodePredicate) => AnyNode[]
    orderOf?: (id: string) => number | undefined
    immutable?: boolean
  }
>()
const diffableNodes = new WeakMap<object, (other: object) => Set<string> | undefined>()

export function hasNodeQueries(nodes: object) {
  return indexedQueries.has(nodes)
}

export function isImmutableNodeRecord(nodes: object) {
  return indexedQueries.get(nodes)?.immutable === true
}

/** Retained document versions keep their own query index, including earlier boundaries. */
export function registerNodeQueries(
  nodes: object,
  query: (where: NodePredicate) => AnyNode[],
  orderOf?: (id: string) => number | undefined,
  options?: { immutable?: boolean },
) {
  indexedQueries.set(nodes, { query, orderOf, immutable: options?.immutable })
}

export function registerNodeDiff(
  nodes: object,
  diffAgainst: (other: object) => Set<string> | undefined,
) {
  diffableNodes.set(nodes, diffAgainst)
}

export function diffRegisteredNodeRecords(before: object, after: object): Set<string> | undefined {
  if (before === after) return new Set()
  return diffableNodes.get(before)?.(after) ?? diffableNodes.get(after)?.(before)
}

/** A draft keeps existing nodes in their scene order when they enter a query's selection. */
export function nodeQueryOrder(nodes: object, id: string): number | undefined {
  return indexedQueries.get(nodes)?.orderOf?.(id)
}

/**
 * The nodes `where` selects, in scene order. On a detached scene this records the selection (its
 * members, absent ones included) instead of a read of every node, so an unrelated node created
 * meanwhile does not invalidate the operation. A record may hold absent entries (a pending edit's
 * view of the scene); they match nothing.
 */
export function queryNodes<T extends AnyNode = AnyNode>(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  where: NodePredicate & { type?: T['type'] | readonly T['type'][] },
): T[]
export function queryNodes(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  where: NodePredicate,
): AnyNode[]
export function queryNodes(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  where: NodePredicate,
): AnyNode[] {
  const indexed = indexedQueries.get(nodes)
  if (indexed) return indexed.query(where) as AnyNode[]
  const reader = readerOf(nodes)
  if (reader) return reader.query({ entity: 'node', where }) as AnyNode[]
  const kinds = Array.isArray(where.type) ? new Set<string>(where.type) : undefined
  return Object.values(nodes).filter(
    (node) => node !== undefined && matchesNodePredicate(node, where, kinds),
  ) as AnyNode[]
}

/** A node's children in order, recorded as an ordered read: for results that depend on order. */
export function orderedChildIds(nodes: SceneNodes, id: string): string[] {
  const reader = readerOf(nodes)
  if (reader) return reader.orderedChildren(id)
  const node = nodes[id]
  return node && 'children' in node && Array.isArray(node.children)
    ? (node.children as unknown[]).filter((child): child is string => typeof child === 'string')
    : []
}

/** The collections `where` selects (by name, case-insensitive, or template), recorded like `queryNodes`. */
export function queryCollections(
  collections: Readonly<Record<string, Collection>>,
  where: CollectionPredicate,
): Collection[] {
  const reader = readerOf(collections)
  if (reader) return reader.query({ entity: 'collection', where })
  return Object.values(collections).filter((collection) =>
    matchesCollectionPredicate(collection, where),
  )
}

/** Indexed read adapter for algorithms that accept a node record; never copies node payloads. */
export function indexedNodeRecord(
  get: (id: string) => AnyNode | undefined,
  byKind: (kind: string) => readonly AnyNode[],
  ids: () => Iterable<string>,
  preferKinds = false,
): Readonly<Record<string, AnyNode>> {
  const nodes = new Proxy({} as Record<string, AnyNode>, {
    get: (target, id, receiver) =>
      (typeof id === 'string' ? get(id) : undefined) ?? Reflect.get(target, id, receiver),
    ownKeys: () => [...ids()],
    getOwnPropertyDescriptor: (_, id) => {
      const node = typeof id === 'string' ? get(id) : undefined
      return node
        ? { value: node, enumerable: true, configurable: true, writable: true }
        : undefined
    },
    has: (target, id) =>
      (typeof id === 'string' && get(id) !== undefined) || Reflect.has(target, id),
  })
  registerNodeQueries(nodes, (where) => {
    const kinds = typeof where.type === 'string' ? [where.type] : where.type
    const parent = typeof where.parentId === 'string' ? get(where.parentId) : undefined
    const candidates =
      preferKinds && kinds
        ? kinds.flatMap((kind) => byKind(kind).map((node) => get(node.id)!))
        : parent && 'children' in parent && Array.isArray(parent.children)
          ? parent.children.flatMap((id) => {
              const node = get(id)
              return node ? [node] : []
            })
          : kinds
            ? kinds.flatMap((kind) => byKind(kind).map((node) => get(node.id)!))
            : [...ids()].map((id) => get(id)!)
    return candidates.filter((node) => matchesNodePredicate(node, where))
  })
  return nodes
}

type BuiltinNodeSchema<T extends AnyNode = AnyNode> = {
  shape: { type: { unwrap: () => { value: T['type'] } } }
}

/** Narrow a scene node using its Zod schema's own type discriminator. */
export function isNode<S extends BuiltinNodeSchema>(
  node: AnyNode | null | undefined,
  schema: S,
): node is Extract<AnyNode, { type: ReturnType<S['shape']['type']['unwrap']>['value'] }> {
  return node != null && node.type === schema.shape.type.unwrap().value
}
