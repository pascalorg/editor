'use client'

import { createContext, Fragment, type ReactNode, useContext, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'

type OverlayEntry = {
  id: number
  container: Element
  element: ReactNode
}

/**
 * Portal channel from an R3F canvas island back into its host React DOM tree.
 * Components inside `<ViewerCanvas>` can project DOM overlays into host containers
 * through the existing React DOM root instead of spawning nested `createRoot` trees.
 */
export class ViewerDomOverlayStore {
  private nextId = 1
  private readonly ids = new WeakMap<object, number>()
  private readonly entries = new Map<object, OverlayEntry>()
  private readonly listeners = new Set<() => void>()
  private snapshot: readonly OverlayEntry[] = []

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): readonly OverlayEntry[] => this.snapshot

  set(key: object, container: Element, element: ReactNode): void {
    const prev = this.entries.get(key)
    if (prev && prev.container === container && prev.element === element) return
    let id = this.ids.get(key)
    if (id === undefined) {
      id = this.nextId++
      this.ids.set(key, id)
    }
    this.entries.set(key, { id, container, element })
    this.emit()
  }

  delete(key: object): void {
    if (!this.entries.delete(key)) return
    this.emit()
  }

  private emit(): void {
    this.snapshot = [...this.entries.values()]
    for (const listener of this.listeners) listener()
  }
}

export const ViewerDomOverlayContext = createContext<ViewerDomOverlayStore | null>(null)

export function useViewerDomOverlayStore(): ViewerDomOverlayStore | null {
  return useContext(ViewerDomOverlayContext)
}

export function ViewerDomOverlays({ store }: { store: ViewerDomOverlayStore }) {
  const entries = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  if (entries.length === 0) return null
  return entries.map((entry) => (
    <Fragment key={entry.id}>{createPortal(entry.element, entry.container)}</Fragment>
  ))
}
