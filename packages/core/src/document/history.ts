import type { DocumentCommit, DocumentPatch } from './types'

type Entry = { pairs: { patch: DocumentPatch; inverse: DocumentPatch }[]; group?: symbol }
export class DocumentHistory {
  private readonly past: Entry[] = []
  private readonly future: Entry[] = []
  private pauses = 0
  private replaying = false
  private gesture?: { key: string; token: symbol; holders: number }
  constructor(
    private readonly replay: (patches: readonly DocumentPatch[]) => void,
    private readonly assertIdle: () => void,
  ) {}
  canUndo(): boolean {
    return this.past.length > 0
  }
  canRedo(): boolean {
    return this.future.length > 0
  }
  pause(): void {
    this.assertIdle()
    this.pauses++
  }
  resume(): void {
    this.assertIdle()
    this.pauses = Math.max(0, this.pauses - 1)
  }
  clear(): void {
    this.assertIdle()
    this.past.length = 0
    this.future.length = 0
    this.gesture = undefined
  }
  /** Owners with the same key share one undo step until all release it. */
  beginGesture(key: string): () => void {
    this.assertIdle()
    if (this.gesture && this.gesture.key !== key)
      throw new Error('Another history gesture is active')
    const gesture = this.gesture ?? { key, token: Symbol(key), holders: 0 }
    this.gesture = gesture
    gesture.holders++
    let released = false
    return () => {
      if (released) return
      released = true
      if (--gesture.holders === 0 && this.gesture === gesture) this.gesture = undefined
    }
  }
  /** @internal */
  record(commit: DocumentCommit): void {
    if (this.replaying) return
    this.future.length = 0
    if (this.pauses || commit.history === 'ignore') {
      // An unrecorded write breaks adjacency; a later gesture must not absorb it.
      if (this.gesture) this.gesture.token = Symbol(this.gesture.key)
      return
    }
    const group = this.gesture?.token
    const pair = { patch: commit.patch, inverse: commit.inverse }
    const last = this.past.at(-1)
    if (group && last?.group === group) last.pairs.push(pair)
    else {
      this.past.push({ pairs: [pair], group })
      if (this.past.length > 50) this.past.shift()
    }
  }
  undo(): void {
    this.move(this.past, this.future, true)
  }
  redo(): void {
    this.move(this.future, this.past, false)
  }
  private move(from: Entry[], to: Entry[], undo: boolean): void {
    this.assertIdle()
    if (this.replaying) throw new Error('History replay is active')
    const entry = from.pop()
    if (!entry) return
    this.gesture = undefined
    to.push(entry)
    this.replaying = true
    try {
      this.replay(
        undo
          ? [...entry.pairs].reverse().map((pair) => pair.inverse)
          : entry.pairs.map((pair) => pair.patch),
      )
    } catch (error) {
      to.pop()
      from.push(entry)
      throw error
    } finally {
      this.replaying = false
    }
  }
}
