'use client'

import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import { matchesNodePredicate, type NodePredicate } from '../runtime/dependencies'
import { queryNodes, registerNodeQueries } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId } from '../schema/types'
import useScene from './use-scene'

const EMPTY_IDS: readonly AnyNodeId[] = []

export function useNode(id: string | null | undefined): AnyNode | undefined {
  const subscribe = useCallback(
    (notify: () => void) =>
      id ? useScene.document.subscribeNode(id as AnyNodeId, notify) : () => {},
    [id],
  )
  const read = useCallback(() => (id ? useScene.document.get(id as AnyNodeId) : undefined), [id])
  return useSyncExternalStore(subscribe, read, read)
}

export function useChildIds(id: string | null | undefined): readonly AnyNodeId[] {
  const subscribe = useCallback(
    (notify: () => void) =>
      id ? useScene.document.subscribeNode(id as AnyNodeId, notify) : () => {},
    [id],
  )
  const read = useCallback(
    () => (id ? useScene.document.children(id as AnyNodeId) : EMPTY_IDS),
    [id],
  )
  return useSyncExternalStore(subscribe, read, read)
}

type KindSource = {
  read: () => readonly AnyNode[]
  subscribe: (notify: () => void) => () => void
}
const kindSources = new WeakMap<object, Map<string, KindSource>>()

function kindSource(type: string): KindSource {
  const document = useScene.document
  let sources = kindSources.get(document)
  if (!sources) {
    sources = new Map()
    kindSources.set(document, sources)
  }
  const cached = sources.get(type)
  if (cached) return cached
  let revision: ReturnType<typeof document.revision> | undefined
  let nodes: readonly AnyNode[] = []
  const listeners = new Set<() => void>()
  let stop: (() => void) | undefined
  const read = () => {
    if (revision !== document.revision()) {
      const next = document.byKind(type)
      if (next.length !== nodes.length || next.some((node, i) => node !== nodes[i])) nodes = next
      revision = document.revision()
    }
    return nodes
  }
  const source = {
    read,
    subscribe: (notify: () => void) => {
      listeners.add(notify)
      stop ??= document.subscribeKind(type, () => {
        read()
        for (const listener of listeners) listener()
      })
      return () => {
        listeners.delete(notify)
        if (!listeners.size) {
          stop?.()
          stop = undefined
        }
      }
    },
  }
  sources.set(type, source)
  return source
}

/** All consumers share the same kind array until one of its nodes changes. */
export function useNodesOfKind(type: string): readonly AnyNode[] {
  const source = kindSource(type)
  return useSyncExternalStore(source.subscribe, source.read, source.read)
}

const WHOLE_RECORD = Symbol('whole-node-record')

/** Derived graph reads subscribe to the ids they resolve, including missing ids,
 * and to membership changes in indexed queries, even when initially empty.
 * Whole-record reads share the document's immutable snapshot, including its query indexes. */
export function useSceneNodeSelector<T>(select: (nodes: Record<string, AnyNode>) => T): T {
  const selectRef = useRef(select)
  selectRef.current = select
  const source = useMemo(() => {
    const document = useScene.document
    let reads = new Map<AnyNodeId, AnyNode | undefined>()
    let queries: NodePredicate[] = []
    let enumerated = false
    let revision: ReturnType<typeof document.revision>
    let selected: typeof select | undefined
    let value: T
    let initialized = false
    let stop: (() => void) | undefined
    let notify: (() => void) | undefined
    let listeningIds = new Set<AnyNodeId>()
    let listeningAll = false

    const listen = () => {
      const all = enumerated || queries.length > 0
      if (
        stop &&
        listeningAll === all &&
        (all ||
          (listeningIds.size === reads.size &&
            [...reads.keys()].every((id) => listeningIds.has(id))))
      )
        return
      stop?.()
      listeningAll = all
      listeningIds = new Set(all ? [] : reads.keys())
      const changed = () => notify?.()
      if (all) {
        stop = document.subscribe((commit) => {
          // Reload can change scene order without replacing any node. Otherwise check
          // both sides: old matches (including departures) and newly matching rows.
          if (enumerated || commit.kind === 'load') return changed()
          for (const id of commit.changedIds) {
            if (reads.has(id)) return changed()
            const node = document.get(id)
            if (node && queries.some((where) => matchesNodePredicate(node, where))) return changed()
          }
          if (revision === commit.base) revision = commit.revision
        })
      } else {
        const unsubscribers = [...reads.keys()].map((id) => document.subscribeNode(id, changed))
        stop = () => {
          for (const unsubscribe of unsubscribers) unsubscribe()
        }
      }
    }
    const read = () => {
      if (
        initialized &&
        selected === selectRef.current &&
        (enumerated || queries.length
          ? revision === document.revision()
          : [...reads].every(([id, node]) => document.get(id) === node))
      )
        return value
      const nextReads = new Map<AnyNodeId, AnyNode | undefined>()
      const nextQueries: NodePredicate[] = []
      let whole = false
      function fullRead(): never {
        whole = true
        throw WHOLE_RECORD
      }
      const nodes: Record<string, AnyNode> = new Proxy({} as Record<string, AnyNode>, {
        get: (_, key) => {
          if (typeof key !== 'string') return undefined
          const id = key as AnyNodeId
          const node = document.get(id)
          nextReads.set(id, node)
          return node
        },
        // Restart before enumeration: never walk a retained history view through this proxy.
        ownKeys: fullRead,
        getOwnPropertyDescriptor: (_, key) =>
          typeof key === 'string' && nodes[key] !== undefined
            ? { enumerable: true, configurable: true, value: nodes[key] }
            : undefined,
        has: (_, key) => typeof key === 'string' && nodes[key] !== undefined,
      })
      registerNodeQueries(
        nodes,
        ({ type, parentId }) => {
          // Keep unbounded and multi-kind derivations on the shared snapshot and its caches.
          if (typeof type !== 'string' || !type) return fullRead()
          const where = { type, parentId }
          const matches = queryNodes(document.retainedView().nodes, where)
          nextQueries.push(where)
          for (const node of matches) nextReads.set(node.id, node)
          return matches
        },
        fullRead,
      )
      const selector = selectRef.current
      try {
        value = selector(nodes)
      } catch (error) {
        if (error !== WHOLE_RECORD) throw error
      }
      if (whole) value = selector(document.view().nodes)
      enumerated = whole
      reads = whole ? new Map() : nextReads
      queries = whole ? [] : nextQueries
      selected = selector
      revision = document.revision()
      initialized = true
      if (notify) listen()
      return value
    }
    return {
      read,
      subscribe: (listener: () => void) => {
        notify = listener
        read()
        listen()
        return () => {
          notify = undefined
          stop?.()
          stop = undefined
        }
      },
    }
  }, [])
  return useSyncExternalStore(source.subscribe, source.read, source.read)
}

export function useNodes(ids: readonly string[]): readonly (AnyNode | undefined)[] {
  return useSceneNodeSelector(useCallback((nodes) => ids.map((id) => nodes[id]), [ids]))
}
