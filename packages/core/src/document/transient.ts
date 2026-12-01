import type { Preview } from './types'
import { freeze, own } from './values'

export class DocumentTransient {
  private readonly previews = new Map<string, Preview>()
  private readonly listeners = new Set<() => void>()
  constructor(private readonly assertAlive: () => void) {}
  read(owner: string): Preview | undefined {
    return this.previews.get(owner)
  }
  entries(): IterableIterator<[string, Preview]> {
    return this.previews.entries()
  }
  clearAll(): void {
    this.assertAlive()
    if (!this.previews.size) return
    this.previews.clear()
    this.emit()
  }
  publish(owner: string, preview: Preview, options?: { transfer?: boolean }): void {
    this.assertAlive()
    const previous = this.previews.get(owner)
    const next: Preview = {}
    for (const key of [
      'transforms',
      'overrides',
      'draftNodes',
      'terrain',
      'remoteTerrain',
    ] as const) {
      const value = preview[key]
      if (value !== undefined)
        Object.assign(next, {
          [key]: value === previous?.[key] ? value : options?.transfer ? freeze(value) : own(value),
        })
    }
    this.previews.delete(owner)
    this.previews.set(owner, Object.freeze(next))
    this.emit()
  }
  clear(owner: string): void {
    this.assertAlive()
    if (this.previews.delete(owner)) this.emit()
  }
  subscribe(listener: () => void): () => void {
    this.assertAlive()
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.error('Preview listener failed', error)
      }
    }
  }
  dispose(): void {
    this.previews.clear()
    this.listeners.clear()
  }
}
