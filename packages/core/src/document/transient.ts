import type { Preview } from './types'
import { own } from './values'

export class DocumentTransient {
  private readonly previews = new Map<string, Preview>()
  private readonly listeners = new Set<() => void>()
  constructor(private readonly assertAlive: () => void) {}
  read(owner: string): Preview | undefined {
    return this.previews.get(owner)
  }
  publish(owner: string, preview: Preview): void {
    this.assertAlive()
    this.previews.set(owner, own(preview))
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
