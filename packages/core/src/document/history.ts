import type { AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import type { CommitKind, DocumentCommit, DocumentPatch } from './types'
import { equal } from './values'

export type HistoryToken = Readonly<{ id: string; label?: string }>
type Pair = { patch: DocumentPatch; inverse: DocumentPatch }
type Entry = {
  token: HistoryToken
  pairs: Pair[]
  group?: symbol
  before?: () => SceneSnapshot
  after?: () => SceneSnapshot
}

// Compare the first inverse and final forward value of each touched field or order slot.
function netZero(pairs: Pair[]): boolean {
  const first = new Map<string, unknown>(),
    last = new Map<string, unknown>()
  const absent = Symbol('absent')
  const values = (patch: DocumentPatch) => {
    const result = new Map<string, unknown>()
    for (const { node } of patch.nodeCreates) result.set(`node:${node.id}`, node)
    for (const { node } of patch.nodeDeletes) result.set(`node:${node.id}`, absent)
    for (const { id, data, removeFields } of patch.nodeUpdates) {
      for (const [field, value] of Object.entries(data)) result.set(`field:${id}:${field}`, value)
      for (const field of removeFields) result.set(`field:${id}:${field}`, absent)
    }
    for (const change of patch.orderChanges ?? [])
      result.set(`order:${change.parentId}:${change.id}`, change.position)
    for (const change of patch.collectionChanges ?? [])
      result.set(`collection:${change.id}`, change.collection)
    for (const change of patch.materialChanges) result.set(`material:${change.id}`, change.material)
    if (patch.pluginInstallState) result.set('plugins', patch.pluginInstallState)
    return result
  }
  for (const pair of pairs) {
    for (const [key, value] of values(pair.inverse)) if (!first.has(key)) first.set(key, value)
    for (const [key, value] of values(pair.patch)) last.set(key, value)
  }
  for (const [key, value] of last) {
    if (key.startsWith('field:')) {
      const id = key.slice(6, key.lastIndexOf(':'))
      if (first.get(`node:${id}`) === absent && last.get(`node:${id}`) === absent) continue
    }
    if (!first.has(key) || !equal(first.get(key), value)) return false
  }
  return true
}

export type HistoryRecord = {
  commit: DocumentCommit
  before?: () => SceneSnapshot
  after?: () => SceneSnapshot
}
export class DocumentHistory {
  /** Optional projection used by a facade whose visible drafts are outside durable history. */
  project?: (record: HistoryRecord) => HistoryRecord | null
  private readonly archived = new WeakMap<HistoryToken, Entry>()
  private amending = false
  private readonly past: Entry[] = []
  private readonly future: Entry[] = []
  private pauses = 0
  private replaying = false
  private gesture?: { token: symbol; holders: number }
  private readonly listeners = new Set<() => void>()
  constructor(
    private readonly replay: (
      patches: readonly DocumentPatch[],
      kind: 'undo' | 'redo',
      returning: readonly DocumentPatch[],
      destination?: () => SceneSnapshot,
      source?: () => SceneSnapshot,
    ) => readonly (DocumentPatch | null)[] | undefined,
    private readonly assertIdle: () => void,
    private readonly notify: (run: () => void) => void = (run) => run(),
  ) {}
  /** Nodes introduced from this past entry onward, excluding later deletions. */
  createdNodeIdsSince(token: HistoryToken): AnyNodeId[] {
    const start = this.past.findIndex((entry) => entry.token === token)
    if (start < 0) return []
    const presence = new Map<AnyNodeId, { before: boolean; after: boolean }>()
    for (const entry of this.past.slice(start))
      for (const { patch } of entry.pairs) {
        for (const { node } of patch.nodeDeletes) {
          const state = presence.get(node.id) ?? { before: true, after: true }
          state.after = false
          presence.set(node.id, state)
        }
        for (const { node } of patch.nodeCreates) {
          const state = presence.get(node.id) ?? { before: false, after: false }
          state.after = true
          presence.set(node.id, state)
        }
      }
    return [...presence].filter(([, state]) => !state.before && state.after).map(([id]) => id)
  }
  /** Restore retained entry tokens for a cancelled legacy interaction. */
  replace(past: readonly HistoryToken[], future: readonly HistoryToken[]): void {
    this.assertIdle()
    const resolve = (token: HistoryToken) => {
      const entry = this.archived.get(token)
      if (!entry) throw new Error('Unknown history entry')
      return entry
    }
    const previous = past.map(resolve),
      next = future.map(resolve)
    this.past.splice(0, this.past.length, ...previous.slice(-50))
    this.future.splice(0, this.future.length, ...next)
    this.emit()
  }
  /** Delayed derived writes complete the most recent authored step. */
  amend<T>(run: () => T): T {
    this.assertIdle()
    const previous = this.amending
    this.amending = true
    try {
      return run()
    } finally {
      this.amending = previous
    }
  }
  canUndo(): boolean {
    return this.past.length > 0
  }
  canRedo(): boolean {
    return this.future.length > 0
  }
  isPaused(): boolean {
    return this.pauses > 0
  }
  pause(): void {
    this.assertIdle()
    this.pauses++
    this.emit()
  }
  resume(): void {
    this.assertIdle()
    this.pauses = Math.max(0, this.pauses - 1)
    this.emit()
  }
  resetPauses(): void {
    this.assertIdle()
    this.pauses = 0
    this.emit()
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  entries(): Readonly<{ past: readonly HistoryToken[]; future: readonly HistoryToken[] }> {
    return Object.freeze({
      past: Object.freeze(this.past.map((e) => e.token)),
      future: Object.freeze(this.future.map((e) => e.token)),
    })
  }
  /** Materialize the exact boundary retained by a token, only on demand. */
  materialize(token: HistoryToken): SceneSnapshot {
    // Subscribers can read the immutable boundary of the newly published cursor.
    const past = this.past.find((entry) => entry.token === token)
    if (past?.before) return past.before()
    const future = this.future.find((entry) => entry.token === token)
    if (future?.after) return future.after()
    throw new Error('History token has expired or has no snapshot')
  }
  clear(): void {
    this.assertIdle()
    this.past.length = 0
    this.future.length = 0
    this.gesture = undefined
    this.pauses = 0
    this.emit()
  }
  /** Overlapping owners share a step until the final owner releases it. */
  beginGesture(key: string): () => void {
    this.assertIdle()
    const gesture = this.gesture ?? { token: Symbol(key), holders: 0 }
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
  record(commit: DocumentCommit, before?: () => SceneSnapshot, after?: () => SceneSnapshot): void {
    if (this.replaying) return
    const projected = this.project?.({ commit, before, after })
    if (projected === null) return
    if (projected) ({ commit, before, after } = projected)
    if (!this.amending && (this.pauses || commit.history === 'ignore')) {
      if (this.gesture) this.gesture.token = Symbol('continued gesture')
      return
    }
    this.future.length = 0
    const group = this.gesture?.token,
      pair = { patch: commit.patch, inverse: commit.inverse },
      last = this.past.at(-1)
    if (last && (this.amending || (group && last.group === group))) {
      last.pairs.push(pair)
      last.after = after
      if (netZero(last.pairs)) this.past.pop()
    } else {
      this.past.push({
        token: Object.freeze({ id: commit.id, label: commit.label }),
        pairs: [pair],
        group,
        before,
        after,
      })
      if (this.past.length > 50) this.past.shift()
    }
    const entry = this.past.at(-1)
    if (entry) this.archived.set(entry.token, entry)
    this.emit()
  }
  undo(steps = 1): void {
    this.move(this.past, this.future, 'undo', steps)
  }
  redo(steps = 1): void {
    this.move(this.future, this.past, 'redo', steps)
  }
  private move(
    from: Entry[],
    to: Entry[],
    kind: Extract<CommitKind, 'undo' | 'redo'>,
    steps: number,
  ): void {
    this.assertIdle()
    if (!Number.isInteger(steps) || steps < 0)
      throw new Error('History steps must be a nonnegative integer')
    if (this.replaying) throw new Error('History replay is active')
    const count = Math.min(steps, from.length)
    if (!count) return
    const entries = from.splice(from.length - count).reverse(),
      gesture = this.gesture
    this.gesture = undefined
    to.push(...entries)
    this.replaying = true
    try {
      const pairs = entries.flatMap((entry) =>
        kind === 'undo' ? [...entry.pairs].reverse() : entry.pairs,
      )
      const forward = kind === 'undo' ? 'inverse' : 'patch'
      const backward = kind === 'undo' ? 'patch' : 'inverse'
      const returning = this.replay(
        pairs.map((pair) => pair[forward]),
        kind,
        pairs.map((pair) => pair[backward]),
        kind === 'undo' ? entries.at(-1)?.before : entries.at(-1)?.after,
        kind === 'undo' ? entries[0]?.after : entries[0]?.before,
      )
      // Publish captured annotations only after the entire replay succeeds.
      if (returning)
        pairs.forEach((pair, index) => {
          const reverse = returning[index]
          if (reverse) pair[backward] = reverse
          else for (const entry of entries) entry.pairs = entry.pairs.filter((p) => p !== pair)
        })
    } catch (error) {
      to.splice(to.length - count)
      from.push(...entries.reverse())
      this.gesture = gesture
      throw error
    } finally {
      this.replaying = false
    }
    this.emit()
  }
  private emit(): void {
    this.notify(() => {
      for (const listener of [...this.listeners]) {
        try {
          listener()
        } catch (error) {
          console.error('History listener failed', error)
        }
      }
    })
  }
  dispose(): void {
    this.clear()
    this.listeners.clear()
  }
}
