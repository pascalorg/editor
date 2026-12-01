'use client'

import { useCallback, useMemo, useSyncExternalStore } from 'react'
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

export function useNodesOfKind(type: string): readonly AnyNode[] {
  const source = useMemo(() => {
    let nodes = useScene.document.byKind(type)
    const read = () => nodes
    const subscribe = (notify: () => void) => {
      const update = () => {
        const next = useScene.document.byKind(type)
        if (next.length === nodes.length && next.every((node, i) => node === nodes[i])) return
        nodes = next
        notify()
      }
      const unsubscribe = useScene.document.subscribeKind(type, update)
      update()
      return unsubscribe
    }
    return { read, subscribe }
  }, [type])
  return useSyncExternalStore(source.subscribe, source.read, source.read)
}

/** Derived graph reads subscribe to the ids they resolve, including missing ids.
 * Enumerating the record deliberately opts into all document commits. */
export function useSceneNodeSelector<T>(select: (nodes: Record<string, AnyNode>) => T): T {
  const source = useMemo(() => {
    const document = useScene.document
    let reads = new Map<AnyNodeId, AnyNode | undefined>()
    let enumerated = false
    let revision: ReturnType<typeof document.revision>
    let value: T
    let initialized = false
    let stop: (() => void) | undefined
    let notify: (() => void) | undefined

    const listen = () => {
      stop?.()
      const changed = () => {
        initialized = false
        notify?.()
      }
      if (enumerated) stop = document.subscribe(changed)
      else {
        const unsubscribers = [...reads.keys()].map((id) => document.subscribeNode(id, changed))
        stop = () => {
          for (const unsubscribe of unsubscribers) unsubscribe()
        }
      }
    }
    const read = () => {
      if (
        initialized &&
        (enumerated
          ? revision === document.revision()
          : [...reads].every(([id, node]) => document.get(id) === node))
      )
        return value
      reads = new Map()
      enumerated = false
      const nodes: Record<string, AnyNode> = new Proxy({} as Record<string, AnyNode>, {
        get: (_, key) => {
          if (typeof key !== 'string') return undefined
          const id = key as AnyNodeId
          const node = document.get(id)
          reads.set(id, node)
          return node
        },
        ownKeys: () => {
          enumerated = true
          return Object.keys(document.view().nodes)
        },
        getOwnPropertyDescriptor: (_, key) =>
          typeof key === 'string' && nodes[key] !== undefined
            ? { enumerable: true, configurable: true, value: nodes[key] }
            : undefined,
        has: (_, key) => typeof key === 'string' && nodes[key] !== undefined,
      })
      value = select(nodes)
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
        }
      },
    }
  }, [select])
  return useSyncExternalStore(source.subscribe, source.read, source.read)
}

export function useNodes(ids: readonly string[]): readonly (AnyNode | undefined)[] {
  return useSceneNodeSelector(useCallback((nodes) => ids.map((id) => nodes[id]), [ids]))
}
