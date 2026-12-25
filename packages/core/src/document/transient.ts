import type { Preview } from './types'
import { equal, freeze, own } from './values'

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
  invalidate(change: (id: string) => 'create' | 'update' | 'delete' | undefined): void {
    let removed = false
    for (const [owner, preview] of this.previews) {
      const inputs = [
        ...(preview.inputIds ?? []),
        ...Object.keys(preview.transforms ?? {}),
        // An override may arrive before its target. Its first appearance is
        // not a conflicting edit. Explicit reads and draft collisions still expire.
        ...Object.keys(preview.overrides ?? {}).filter((id) => change(id) !== 'create'),
        ...(preview.draftNodes ?? []).flatMap((node) => [node.id, node.parentId]),
      ]
      if (inputs.some((id) => id && change(id))) {
        this.previews.delete(owner)
        removed = true
        continue
      }
      // Terrain commits before the brush ends. Keep the live samples until then,
      // but drop both local and remote strokes for a deleted site independently.
      let next: Preview | undefined
      for (const key of ['terrain', 'remoteTerrain'] as const) {
        const strokes = preview[key]
        if (!strokes || !Object.keys(strokes).some((id) => change(id) === 'delete')) continue
        const remaining = Object.entries(strokes).filter(([id]) => change(id) !== 'delete')
        next ??= { ...preview }
        if (remaining.length)
          Object.assign(next, { [key]: Object.freeze(Object.fromEntries(remaining)) })
        else delete next[key]
      }
      if (next) {
        if (Object.keys(next).length) this.previews.set(owner, Object.freeze(next))
        else this.previews.delete(owner)
        removed = true
      }
    }
    if (removed) this.emit()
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
    if (previous && this.repeats(owner, previous, preview)) return
    const next: Preview = {}
    for (const key of [
      'inputIds',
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
  /**
   * A drag publishes at every pointer move, but what it shows snaps from place to place. Telling
   * that the same preview came again rebuilt every node it touches. Terrain is always told: its
   * samples are written in place. So is an owner overtaken by another: the last one wins.
   */
  private repeats(owner: string, previous: Preview, preview: Preview): boolean {
    if (preview.terrain || preview.remoteTerrain) return false
    let last: string | undefined
    for (last of this.previews.keys());
    return last === owner && equal(previous, preview)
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
