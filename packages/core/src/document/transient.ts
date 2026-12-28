import type { AnyNode } from '../schema/types'
import type { Preview } from './types'
import { equal, freeze, own } from './values'

type Lists = Record<string, { children: string[] }>
/** Where a node stands, for an owner that does not say what it read. */
const PLACE: readonly string[] = ['parentId', 'position', 'rotation']

const notChildren = (field: string) => field !== 'children'

export class DocumentTransient {
  private readonly previews = new Map<string, Preview>()
  private readonly listeners = new Set<() => void>()
  private merged?: Preview
  private placedBy = new Map<string, Preview>()
  private lists = new Map<string, { from: readonly string[]; key: string; patch: Lists[string] }>()
  /** The stored nodes that say which child lists are shown. */
  private readonly tree = new Set<string>()
  private holds = 0
  constructor(
    private readonly assertAlive: () => void,
    private readonly nodeOf: (id: string) => AnyNode | undefined,
  ) {}
  read(owner: string): Preview | undefined {
    return this.previews.get(owner)
  }
  entries(): IterableIterator<[string, Preview]> {
    return this.previews.entries()
  }
  /**
   * All previews as one. Whoever proposes a parent for a node also places it, whole: a pose or a
   * host of another owner is one in another frame. One that would hang a node from itself is left
   * out.
   */
  proposed(): Preview {
    if (this.merged) return this.merged
    const merged: Preview = {}
    const placedBy = new Map<string, Preview>()
    this.placedBy = placedBy
    this.tree.clear()
    for (const preview of this.previews.values())
      for (const [id, { parentId }] of Object.entries(preview.overrides ?? {}))
        if (parentId !== undefined) placedBy.set(id, preview)
    for (const id of placedBy.keys()) {
      const seen = new Set<unknown>()
      const parentOf = (at: string) =>
        placedBy.has(at) ? placedBy.get(at)!.overrides![at]!.parentId : this.nodeOf(at)?.parentId
      for (let at: unknown = id; at; at = parentOf(at as string)) {
        if (seen.has(at)) {
          placedBy.delete(id)
          break
        }
        seen.add(at)
        this.tree.add(at as string)
      }
    }
    const merge = (preview: Preview, channel: 'transforms' | 'overrides', id: string) => {
      const values = merged[channel] as Record<string, object>
      let value: object = preview[channel]![id]!
      const placing = placedBy.get(id)
      if (channel === 'overrides' && placing && placing !== preview) {
        const theirs = placing.inputFields?.[id] ?? PLACE
        value = Object.fromEntries(Object.entries(value).filter(([key]) => !theirs.includes(key)))
      }
      values[id] = channel === 'overrides' && values[id] ? { ...values[id], ...value } : value
    }
    for (const preview of this.previews.values()) {
      for (const channel of ['transforms', 'overrides'] as const) {
        if (preview[channel]) merged[channel] ??= {}
        for (const id of Object.keys(preview[channel] ?? {}))
          if (
            preview.overrides?.[id]?.parentId === undefined &&
            (channel === 'overrides' || !placedBy.has(id))
          )
            merge(preview, channel, id)
      }
      for (const channel of ['terrain', 'remoteTerrain', 'added'] as const)
        if (preview[channel])
          Object.assign(merged, { [channel]: { ...merged[channel], ...preview[channel] } })
    }
    for (const [id, preview] of placedBy)
      for (const channel of ['transforms', 'overrides'] as const)
        if (preview[channel]?.[id]) merge(preview, channel, id)
    this.merged = merged
    return merged
  }
  /** The node as it is stored, or as a preview adds it. */
  standing(id: string): AnyNode | undefined {
    return this.nodeOf(id) ?? this.shown().added?.[id]
  }
  /** Whether a node is shown where another owner proposes it. */
  placedByOther(owner: string, id: string): boolean {
    this.proposed()
    const by = this.placedBy.get(id)
    return !!by && by !== this.previews.get(owner)
  }
  /**
   * The child lists shown: those of the document as it stands, with every node on the host proposed
   * for it. The same list while neither changes.
   */
  childLists(): Lists {
    const { overrides = {}, added = {} } = this.proposed()
    const out = new Map<string, string[]>()
    const into = new Map<string, string[]>()
    for (const [id, preview] of this.placedBy) {
      const from = this.nodeOf(id)?.parentId
      const to = preview.overrides![id]!.parentId as string | null
      if (from === undefined || to === from) continue
      if (from) out.set(from, [...(out.get(from) ?? []), id])
      if (to) into.set(to, [...(into.get(to) ?? []), id])
    }
    for (const { id, parentId } of Object.values(added))
      if (parentId && !this.nodeOf(id)) into.set(parentId, [...(into.get(parentId) ?? []), id])
    const known = this.lists
    this.lists = new Map()
    const lists: Lists = {}
    for (const id of new Set([...out.keys(), ...into.keys()])) {
      this.tree.add(id)
      const host = this.standing(id)
      if (!host || !('children' in host)) continue
      const from = ((overrides[id]?.children ?? host.children) as string[] | undefined) ?? []
      const [left = [], joined = []] = [out.get(id), into.get(id)]
      const key = `${left}|${joined}`
      let list = known.get(id)
      if (list?.from !== from || list.key !== key) {
        const stay = from.filter((child) => !left.includes(child) && !joined.includes(child))
        list = { from, key, patch: { children: [...stay, ...joined] } }
      }
      this.lists.set(id, list)
      lists[id] = list.patch
    }
    return lists
  }
  get held(): boolean {
    return this.holds > 0
  }
  /** What is drawn of the proposals: all of them, or none while a picture is taken. */
  shown(): Preview {
    return this.holds ? {} : this.proposed()
  }
  /**
   * Draws what is committed, whatever is proposed, until the returned function is called. The
   * proposals stand, may go on, and are told to everyone but who draws.
   */
  hold(): () => void {
    this.assertAlive()
    this.holds++
    this.emit()
    let held = true
    return () => {
      if (!held) return
      held = false
      this.holds--
      this.emit()
    }
  }
  /** `fields` are those an update changed; what follows from other nodes, as children, is not one. */
  invalidate(
    change: (id: string) => 'create' | 'update' | 'delete' | undefined,
    fields: (id: string) => ReadonlySet<string>,
  ): void {
    let removed = false
    const touches = (id: string, read?: readonly string[]) => {
      const kind = change(id)
      if (kind !== 'update') return !!kind
      const changed = fields(id)
      return read ? read.some((field) => changed.has(field)) : [...changed].some(notChildren)
    }
    for (const [owner, preview] of this.previews) {
      const inputs = [
        ...Object.keys(preview.transforms ?? {}),
        // An override may arrive before its target. Its first appearance is
        // not a conflicting edit. Explicit reads and draft collisions still expire.
        ...Object.keys(preview.overrides ?? {}).filter((id) => change(id) !== 'create'),
        ...(preview.draftNodes ?? []).flatMap((node) => [node.id, node.parentId]),
      ]
      const reads = preview.inputFields
      if (
        inputs.some((id) => id && (reads?.[id] ? touches(id, reads[id]) : change(id))) ||
        preview.inputIds?.some((id) => touches(id)) ||
        Object.values(preview.added ?? {}).some(
          ({ id, parentId }) => change(id) || (parentId && change(parentId) === 'delete'),
        )
      ) {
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
    if (removed || [...this.tree].some(change)) this.emit()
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
    const taken = options?.transfer ? freeze : own
    // What says the same of a node as before is the same: only its pose may go on changing.
    const said = ([id, value]: [string, Record<string, unknown>]) => {
      const before = previous?.overrides?.[id]
      return [id, before && equal(before, value) ? before : taken(value)]
    }
    for (const key of [
      'inputIds',
      'inputFields',
      'transforms',
      'overrides',
      'draftNodes',
      'added',
      'terrain',
      'remoteTerrain',
    ] as const) {
      const value = preview[key]
      if (value === undefined) continue
      if (value === previous?.[key]) Object.assign(next, { [key]: value })
      else if (key !== 'overrides') Object.assign(next, { [key]: taken(value) })
      else next[key] = freeze(Object.fromEntries(Object.entries(value).map(said)))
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
    this.merged = undefined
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
