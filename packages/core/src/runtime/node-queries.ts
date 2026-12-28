import type { SceneNodes } from '../agent-operations/types'
import { finishSteps } from '../ingress/steps'
import type { BoundaryNode } from '../lib/room-topology-index'
import { isRoomBoundary, roomBoundaryKinds } from '../registry/room-boundaries'
import type { AnyNode, Collection, WallNode, ZoneNode } from '../schema'
import { nativeRecord } from '../schema/element-base-kinds'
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
  return () => indexedQueries.delete(nodes)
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

/** The walls drawn on a level, or in the whole scene, in scene order. A wall whose shape comes from
 * a file, a script or a mesh has no line to read and is left out. */
export function queryWalls(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  parentId?: string | null,
): WallNode[] {
  return queryNodes<WallNode>(nodes, {
    type: 'wall',
    ...(parentId === undefined ? {} : { parentId }),
  }).filter(nativeRecord)
}

/** What is drawn on a level and bounds its rooms, in scene order. */
export function queryBoundaries(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  parentId: string | null,
): BoundaryNode[] {
  return queryNodes(nodes, { type: roomBoundaryKinds(), parentId }).filter(isRoomBoundary)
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

const reverseElements = new WeakMap<object, (id: string) => Iterable<string>>()

export function registerElementDependents(nodes: object, read: (id: string) => Iterable<string>) {
  reverseElements.set(nodes, read)
}
export function elementDependents(nodes: object, id: string) {
  return reverseElements.get(nodes)?.(id)
}

/** A private read boundary for planners that start with an unindexed, stored graph. */
export function* indexNodeRecordSteps(
  nodes: Readonly<Record<string, AnyNode>>,
  immutableNode?: (node: AnyNode) => boolean,
): Generator<void, Readonly<Record<string, AnyNode>>> {
  if (hasNodeQueries(nodes)) return nodes
  const indexed: Record<string, AnyNode> = {}
  const all: AnyNode[] = []
  const byType = new Map<string, AnyNode[]>()
  const byParent = new Map<string | null, AnyNode[]>()
  const byParentType = new Map<string, AnyNode[]>()
  const order = new Map<string, number>()
  let idx = 0
  let allFrozen = !!immutableNode
  for (const id in nodes) {
    yield
    const node = nodes[id]
    if (!node) continue
    indexed[id] = node
    all.push(node)
    if (allFrozen && !immutableNode!(node)) allFrozen = false
    order.set(node.id, idx++)
    const tList = byType.get(node.type)
    if (tList) tList.push(node)
    else byType.set(node.type, [node])
    const parent = node.parentId ?? null
    const pList = byParent.get(parent)
    if (pList) pList.push(node)
    else byParent.set(parent, [node])
    const ptKey = `${parent ?? ''}\0${node.type}`
    const ptList = byParentType.get(ptKey)
    if (ptList) ptList.push(node)
    else byParentType.set(ptKey, [node])
  }
  const selections = new Map<string, AnyNode[]>()
  registerNodeQueries(
    indexed,
    (where: NodePredicate) => {
      const { type, parentId } = where
      if (parentId !== undefined && typeof type === 'string') {
        return [...(byParentType.get(`${parentId ?? ''}\0${type}`) ?? [])]
      }
      if (parentId !== undefined && type === undefined) {
        return [...(byParent.get(parentId) ?? [])]
      }
      if (parentId === undefined && typeof type === 'string') {
        return [...(byType.get(type) ?? [])]
      }
      if (parentId === undefined && type && typeof type !== 'string') {
        const key = JSON.stringify(type)
        let selected = selections.get(key)
        if (!selected) {
          const kinds = new Set(type)
          selected = all.filter((node) => kinds.has(node.type))
          selections.set(key, selected)
        }
        return [...selected]
      }
      const kinds = Array.isArray(type) ? new Set<string>(type) : undefined
      const source = parentId !== undefined ? (byParent.get(parentId) ?? []) : all
      return source.filter((node) => matchesNodePredicate(node, where, kinds))
    },
    (id) => order.get(id),
    allFrozen ? { immutable: true } : undefined,
  )
  return indexed
}

/**
 * A scene that stays as it is while it is read, such as during an export: what is derived from it
 * (levels, footprints, ceilings) is worked out once. Change none of its nodes while it is in use.
 */
export function readOnlyNodeRecord<T extends Readonly<Record<string, AnyNode>>>(nodes: T): T {
  if (hasNodeQueries(nodes)) return nodes
  return finishSteps(indexNodeRecordSteps(nodes, () => true)) as T
}

type SpatialNodes = Readonly<Record<string, AnyNode | undefined>>
/** Resolve only a direct owner. Use levelOf for the enclosing storey of a nested object. */
export function levelById(nodes: SpatialNodes, id: string | null | undefined) {
  const node = id == null ? undefined : nodes[id]
  return node?.type === 'level' ? node : undefined
}
export function roomById(nodes: SpatialNodes | undefined, id: string | null | undefined) {
  const node = id == null ? undefined : nodes?.[id]
  return node?.type === 'zone' ? node : undefined
}
export function roomsOf(nodes: SpatialNodes, levelId: string | null) {
  return queryNodes<ZoneNode>(nodes, { type: 'zone', parentId: levelId })
}
