import type { DocumentCommit, Revision, SceneDocument } from '@pascal-app/core/document'
import { isElementNode } from '@pascal-app/core/element-class-names'
import type { AnyNode, AnyNodeId } from '@pascal-app/core/schema'
import { postTask, yieldTask } from '@pascal-app/core/yield-task'
import { Matrix4 } from 'three'
import type { RenderCompiler } from './render-compiler'
import type { CompilerPrimitive } from './types'

export const INTENT_FOLLOWER_TINT = { color: 0x63_66_f1, amount: 0.35 } as const

/** How long finished builds may wait for the rest of their batch (each publication rebuilds the
 * pages it touches, with new pipelines). Edits publish at once: nothing else is outstanding. */
const BATCH_WAIT_MS = 600
/**
 * Primitives one publication takes. Staging and publishing are synchronous and cost a few
 * microseconds per primitive, so a 50k-element load published at once held the main thread for
 * hundreds of milliseconds; the rest publishes on the next task.
 */
const PUBLISH_PRIMITIVES = 4096
const MAX_IN_FLIGHT = 256
/**
 * What one step of a drag may take before the frame that follows it, in milliseconds: past it no
 * further build and no publication begins. The rest is done between that frame and the next.
 */
export const HAND_STEP_MS = 10
/** Vertices published in the middle of a step: more is prepared by the workers. */
const HAND_VERTICES = 200_000
const WORKER_ROW_SLICE = 512

export type CompilerBuild = {
  primitives: CompilerPrimitive[]
  dependencies: readonly string[]
  /**
   * All the build was made from, as {@link keepInputs} holds it. Without it the build repeats
   * whenever asked for.
   */
  inputs?: unknown
}
export type DocumentCompilerAdapter = {
  owns(node: AnyNode): boolean
  /**
   * `inputs` is what {@link inputs} just told of the node, when the compiler asked. `atOnce`: part
   * of a step of a drag that is better built here, if it takes little, than sent away.
   */
  build(
    node: AnyNode,
    rows?: readonly number[],
    inputs?: unknown,
    atOnce?: boolean,
  ): CompilerBuild | Promise<CompilerBuild>
  /** Milliseconds a build of the node is expected to take, if that is known. */
  cost?(node: AnyNode): number | undefined
  /** What `build` would be made from now. */
  inputs?(node: AnyNode, rows?: readonly number[]): unknown
  preview(
    node: AnyNode,
    changed: ReadonlySet<string>,
    published: boolean,
  ): Matrix4 | { delta: Matrix4; rebuild: true } | null
  previewDependents?(ids: ReadonlySet<string>): Iterable<string>
  previewDelta?(node: AnyNode, delta: readonly [number, number, number]): Matrix4
  wake?(): void
  /** Whether work may continue on tasks between frames; frames and explicit flushes always run. */
  continueOnTasks?(): boolean
  reset?(): void
  ready?(id: AnyNodeId): void
  /** Asked for again, and still as it is drawn: nothing was built. */
  stood?(id: AnyNodeId): void
  changed(ids: readonly AnyNodeId[]): void
}

/** Plain data compared by value; what cannot be compared counts as changed. */
export function sameInputs(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  if (a instanceof Map || a instanceof Set)
    return sameInputs([...a], [...(b as Map<unknown, unknown> | Set<unknown>)])
  if (Array.isArray(a) || ArrayBuffer.isView(a)) {
    const [left, right] = [a, b] as unknown as [ArrayLike<unknown>, ArrayLike<unknown>]
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i++) if (!sameInputs(left[i], right[i])) return false
    return true
  }
  const left = a as Record<string, unknown>,
    right = b as Record<string, unknown>
  const keys = Object.keys(left),
    others = Object.keys(right)
  // In the same order: a build may read a record as a list.
  return (
    keys.length === others.length &&
    keys.every((key, index) => key === others[index] && sameInputs(left[key], right[key]))
  )
}

/** Frozen all the way down, as the nodes of a scene are: it never changes. */
const frozen = new WeakSet<object>()

/**
 * What a build was made from, as it is now: what may still be written to is copied, what cannot be
 * is held as it is. Of anything that is not plain data nobody can tell, so it equals nothing.
 */
export function keepInputs(value: unknown): unknown {
  if (typeof value === 'function') return Symbol('untold')
  if (typeof value !== 'object' || !value || frozen.has(value)) return value
  if (value instanceof Map) return new Map(keepInputs([...value]) as [unknown, unknown][])
  if (value instanceof Set) return new Set(keepInputs([...value]) as unknown[])
  if (ArrayBuffer.isView(value) && 'slice' in value) return (value as Float32Array).slice()
  let kept: unknown[] | Record<string, unknown>
  if (Array.isArray(value)) kept = value.map(keepInputs)
  else {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return Symbol('untold')
    kept = Object.create(prototype) as Record<string, unknown>
    for (const [key, field] of Object.entries(value)) kept[key] = keepInputs(field)
  }
  if (
    !Object.isFrozen(value) ||
    Object.entries(value).some(([key, field]) => field !== (kept as Record<string, unknown>)[key])
  )
    return kept
  frozen.add(value)
  return value
}

/** Whether a part would be drawn as it is. Its buffers are told apart by their hash. */
function sameDraw(a: CompilerPrimitive, b: CompilerPrimitive): boolean {
  const { material, alternateMaterial, cutterModel, part, ...rest } = a
  const { material: m, alternateMaterial: am, cutterModel: cm, part: p, ...other } = b
  const plain = (value: typeof part) =>
    Object.fromEntries(Object.entries(value).filter(([, field]) => !ArrayBuffer.isView(field)))
  return (
    material === m &&
    alternateMaterial === am &&
    cutterModel === cm &&
    sameInputs(rest, other) &&
    sameInputs(plain(part), plain(p))
  )
}

/** Maps exact document/row patches to bounded compiler inputs; builder registration lives in the host. */
export class DocumentCompiler {
  private readonly generations = new Map<AnyNodeId, number>()
  private readonly rowAddresses = new Map<string, Map<number, string>>()
  private readonly owned = new Set<string>()
  private readonly dependencies = new Map<string, Set<string>>()
  private readonly dependents = new Map<string, Set<string>>()
  private readonly pending = new Map<AnyNodeId, Set<number> | null>()
  private readonly fullRebuilds = new Set<AnyNodeId>()
  private readonly shapePreviews = new Set<AnyNodeId>()
  private readonly transientIds = new Set<string>()
  private readonly previewKeys = new Set<string>()
  private readonly tintedFollowers = new Set<string>()
  private loading = true
  private disposed = false
  /** What is being published. */
  private applying: ReadonlyMap<AnyNodeId, unknown> | undefined
  private uploadYield?: () => Promise<void>
  private activeApply?: Promise<boolean>
  private readonly builds = new Set<Promise<void>>()
  /** Builds per node. Row slices of one node may be in flight together; a full build is alone. */
  private readonly inFlight = new Map<AnyNodeId, { tickets: Set<object>; rows: boolean }>()
  private flying = 0
  /**
   * A build made while the scene arrives is provisional: anything it read may still have grown.
   * Kept with its inputs until the last packet, then built again where they have changed (null) or
   * were not told.
   */
  private readonly provisional = new Map<
    AnyNodeId,
    { rows: number[] | undefined; inputs: unknown }[] | null
  >()
  /** What the drawn build of a node was made from. One record per node, replaced with its build. */
  private readonly made = new Map<AnyNodeId, unknown>()
  /** Pending only because something they read was edited or built again. */
  private readonly readers = new Set<AnyNodeId>()
  /** Built while something was moved or reshaped, maybe from it: looked at again when it is let go. */
  private readonly posed = new Set<AnyNodeId>()
  private previewing = false
  /** The packet that arrived last. */
  private arrived = 0
  private readonly ready = new Map<
    AnyNodeId,
    { rows: Set<number> | null; revision: Revision; built?: CompilerBuild; error?: unknown }
  >()
  private readonly stops: (() => void)[]
  private readySince = 0
  private scheduledAt?: number
  private activeFlush?: Promise<void>
  private aheadAsked = false
  /** What is still away when a step of a drag was asked for: the last of it publishes the step. */
  private landing = false
  /** What is asked for is a step of a drag, not an edit: what takes little is built here. */
  private atOnce = false
  /** The document when something was last held: written since, what is asked for is that edit. */
  private heldAt?: number
  /** When the step being built has to leave the page to its frame. */
  private deadline = Number.POSITIVE_INFINITY
  /** A node is being resolved or built, which only reads. */
  private reading = false
  /** What a build asked for all the same: see `ask`. */
  private refused?: Error
  private noted = 0
  /** Ends each wait for everything to be built. */
  private readonly waits = new Set<(error?: unknown) => void>()

  constructor(
    readonly compiler: RenderCompiler,
    readonly document: SceneDocument,
    private readonly adapter: DocumentCompilerAdapter,
  ) {
    compiler.expectRevision(document.revision())
    for (const node of document.query({}))
      if (adapter.owns(node)) {
        this.pending.set(node.id, null)
        this.owned.add(node.id)
      }
    this.stops = [
      document.subscribe((commit) => this.commit(commit)),
      document.transient.subscribe(() => {
        this.preview()
        if (this.previewing) this.heldAt = document.revision().sequence
        this.ahead()
      }),
    ]
  }

  /**
   * Something `id` reads was edited or is built again: it is built again too if what it is made
   * from has changed by the time its turn comes. Unknown, or not drawn yet, counts as changed.
   */
  private reader(id: AnyNodeId): void {
    if (
      this.loading ||
      this.applying?.has(id) ||
      !this.made.has(id) ||
      this.inFlight.has(id) ||
      this.ready.has(id) ||
      this.provisional.has(id)
    ) {
      this.dirty(id)
      return
    }
    // What was asked for by name stays so.
    const forced = this.pending.has(id) && !this.readers.has(id)
    this.dirty(id)
    if (!forced) this.readers.add(id)
  }

  private dirty(id: AnyNodeId, rows?: Set<number>): void {
    this.readers.delete(id)
    this.schedule()
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
    const ready = this.ready.get(id)
    if (ready) {
      this.ready.delete(id)
      rows = rows && ready.rows ? new Set([...rows, ...ready.rows]) : undefined
    }
    if (!rows) this.provisional.delete(id)
    if (this.pending.get(id) === null) return
    if (!rows) this.pending.set(id, null)
    else {
      let pending = this.pending.get(id)
      if (!pending) {
        pending = new Set()
        this.pending.set(id, pending)
      }
      for (const row of rows) pending.add(row)
    }
  }

  private commit(commit: DocumentCommit): void {
    this.loading = commit.kind === 'load'
    this.atOnce = false
    const appended = commit.kind === 'load' && commit.base.epoch === commit.revision.epoch
    this.compiler.expectRevision(commit.revision, appended)
    if (commit.kind === 'load') this.arrived = commit.revision.sequence
    if (commit.kind === 'load' && !appended) {
      for (const end of this.waits) end(new Error('The scene was replaced'))
      this.inFlight.clear()
      this.flying = 0
      this.landing = false
      this.builds.clear()
      this.provisional.clear()
      this.made.clear()
      this.readers.clear()
      this.posed.clear()
      this.ready.clear()
      this.generations.clear()
      this.adapter.reset?.()
      this.compiler.clear()
      this.owned.clear()
      this.previewKeys.clear()
      this.tintedFollowers.clear()
      this.shapePreviews.clear()
      this.transientIds.clear()
      this.rowAddresses.clear()
      this.fullRebuilds.clear()
      this.pending.clear()
      this.dependencies.clear()
      this.dependents.clear()
      for (const node of this.document.query({}))
        if (this.adapter.owns(node)) {
          this.owned.add(node.id)
          this.dirty(node.id)
        }
      this.compiler.notifyOwnership()
      return
    }
    let ownershipChanged = false
    for (const id of commit.changedIds) {
      if (!this.document.transient.standing(id)) this.posed.delete(id)
      // A failure belongs to the attempted input. Editing it is a fresh attempt.
      if (this.tryAgain(id)) ownershipChanged = true
    }
    if (
      ownershipChanged ||
      commit.patch.pluginInstallState ||
      commit.patch.nodeCreates.length ||
      commit.patch.nodeDeletes.length ||
      commit.patch.orderChanges?.length ||
      commit.patch.childOrders?.length ||
      commit.patch.nodeUpdates.some(
        ({ data, removeFields }) =>
          'parentId' in data ||
          'children' in data ||
          removeFields?.includes('parentId') ||
          removeFields?.includes('children'),
      )
    )
      this.compiler.notifyOwnership()
    this.goOn()
    const repainted = commit.patch.materialChanges.flatMap(({ id }) => [
      ...((this.dependents.get(`material:${id}`) ?? []) as Set<AnyNodeId>),
    ])
    this.invalidateNodes(
      [...commit.changedIds, ...repainted],
      [],
      new Map(commit.patch.nodeUpdates.map((update) => [update.id as string, update])),
    )
    // Every row wears the material, whichever of them were edited too.
    for (const id of repainted) this.dirty(id)
    if (commit.patch.pluginInstallState) this.invalidateAll()
  }

  /** Forgets that `id` failed, and says anew who draws it. Returns whether that is another. */
  private tryAgain(id: AnyNodeId): boolean {
    const failed = this.compiler.islandNodes.delete(id)
    const node = this.document.transient.standing(id)
    const owns = !!node && this.adapter.owns(node)
    const changed = failed || owns !== this.owned.has(id)
    if (owns) this.owned.add(id)
    else this.owned.delete(id)
    return changed
  }

  /** The one way out of what is provisional: once all is here and nothing else waits, look at it. */
  private goOn(): void {
    if (!this.provisional.size || this.document.isPartialLoad || this.applying) return
    if (this.pending.size || this.ready.size || this.flying) return
    this.schedule()
    this.adapter.wake?.()
  }

  /**
   * After the last packet, while nothing else is waiting: resolve again what the provisional builds
   * were made from. Those that would come out the same stay as they are drawn.
   */
  private recheck(started: number, budgetMs: number): void {
    if (this.document.isPartialLoad || !this.provisional.size) return
    for (const [id, builds] of this.provisional) {
      const compared = builds?.every(({ inputs }) => inputs !== undefined)
      while (compared && builds!.length) {
        if (performance.now() - started >= budgetMs) return
        if (this.stands(id, builds!.pop()!)) continue
        this.provisional.set(id, null)
        break
      }
      if (compared && this.provisional.get(id)?.length === 0) this.provisional.delete(id)
    }
    // Together, so that a page is made again once.
    const again = [...this.provisional]
    this.provisional.clear()
    // What failed may only have been missing something.
    let islands = false
    for (const [id] of again) if (this.tryAgain(id)) islands = true
    if (islands) this.compiler.notifyOwnership()
    this.invalidateNodes(again.flatMap(([id, builds]) => (builds ? [] : id)))
    for (const [id, builds] of again) if (builds) this.dirty(id)
    if (!this.pendingCount) this.loading = false
    this.adapter.wake?.()
  }

  /** While loading, a build that came out as the last one leaves the pages alone. */
  private drawn(keys: ReadonlySet<string>, built: CompilerBuild | undefined): boolean {
    return (
      this.loading &&
      built?.primitives.length === keys.size &&
      built.primitives.every((entry) => {
        const slot = this.compiler.identity.slots.get(entry.key)
        return !!slot && keys.has(entry.key) && sameDraw(slot.primitive, entry)
      })
    )
  }

  private stands(
    id: AnyNodeId,
    { rows, inputs }: { rows: number[] | undefined; inputs: unknown },
  ): boolean {
    const node = this.document.transient.standing(id)
    try {
      return (
        !node ||
        (this.adapter.owns(node) &&
          this.read(() => sameInputs(inputs, this.adapter.inputs?.(node, rows))))
      )
    } catch {
      return false
    }
  }

  private read<T>(run: () => T): T {
    this.reading = true
    try {
      return run()
    } finally {
      this.reading = false
    }
  }

  /**
   * Builds read, they do not ask for builds: two that ask for each other would go on for ever. One
   * that does fails the next pass in development, and waits for the next frame in production.
   */
  private ask(run: () => void): void {
    if (!this.reading) {
      run()
    } else if (process.env.NODE_ENV === 'production') {
      this.noted++
      setTimeout(() => {
        this.noted--
        if (!this.disposed) run()
      }, 16)
    } else {
      this.refused = new Error('A build cannot ask for a build')
      console.error(this.refused)
    }
  }

  invalidateNode(id: AnyNodeId): void {
    this.ask(() => this.invalidateNodes([id]))
  }

  /** What these are made from may have changed: only those where it has are built again. */
  recheckNodes(ids: Iterable<AnyNodeId>): void {
    this.ask(() => this.invalidateNodes([], ids))
  }

  /** Those asked for by name are built; what reads them, or reads its readers, if it changed. */
  private invalidateNodes(
    ids: readonly AnyNodeId[],
    readers: Iterable<AnyNodeId> = [],
    updates?: ReadonlyMap<string, DocumentCommit['patch']['nodeUpdates'][number]>,
  ): void {
    const asked = new Set<string>(ids)
    // Hosts and their cutters may depend on each other.
    const affected = new Set<string>([...ids, ...readers])
    for (const key of affected) {
      const id = key as AnyNodeId
      const node = this.document.transient.standing(id)
      const update = updates?.get(key)
      const fields = update
        ? [...Object.keys(update.data), ...(update.removeFields ?? [])]
        : undefined
      if (
        (node && this.adapter.owns(node)) ||
        this.compiler.identity.nodes.has(id) ||
        this.compiler.emptyNodes.has(id) ||
        this.dependencies.has(id) ||
        this.compiler.islandNodes.has(id)
      ) {
        if (!asked.has(key)) this.reader(id)
        else if (node && fields?.length && fields.every((f) => /^placements\.rows\.\d+$/.test(f)))
          this.dirty(id, new Set(fields.map((field) => Number(field.split('.')[2]))))
        else this.dirty(id)
      }
      if (
        updates &&
        (node?.type === 'level' || node?.type === 'building' || node?.type === 'site') &&
        (!fields || fields.every((field) => field === 'children' || field === 'name'))
      )
        continue
      for (const dependent of this.dependents.get(key) ?? []) affected.add(dependent)
    }
  }

  invalidateAll(): void {
    this.ask(() => {
      for (const node of this.document.query({}))
        if (this.adapter.owns(node) || this.compiler.identity.nodes.has(node.id))
          this.dirty(node.id)
    })
  }

  /** Queue sizes for the perf probe. */
  census(): Record<string, number | boolean> {
    let pendingRows = 0
    for (const rows of this.pending.values()) pendingRows += rows?.size ?? 0
    return {
      pending: this.pending.size,
      pendingRows,
      inFlight: this.inFlight.size,
      ready: this.ready.size,
      provisional: this.provisional.size,
      known: this.generations.size,
      posed: this.posed.size,
      applying: !!this.applying,
      scheduled: this.scheduledAt !== undefined,
    }
  }

  isPending(id: AnyNodeId) {
    return this.pending.has(id) || this.inFlight.has(id) || this.ready.has(id)
  }

  get pendingCount(): number {
    return (
      this.pending.size +
      this.inFlight.size +
      this.ready.size +
      this.noted +
      Number(!!this.refused) +
      Number(!!this.applying) +
      (this.document.isPartialLoad ? 0 : this.provisional.size)
    )
  }

  /** Until everything is built; rejects when the scene is replaced, or the caller gives up. */
  settle(yieldUpload?: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const end = (error?: unknown) => {
        if (!this.waits.delete(end)) return
        this.uploadYield = undefined
        error ? reject(error) : resolve()
      }
      this.waits.add(end)
      signal?.addEventListener('abort', () => end(signal.reason), { once: true })
      this.uploadYield = yieldUpload
      const run = async () => {
        while (!this.disposed && this.waits.has(end) && this.pendingCount) {
          await this.flush(Number.POSITIVE_INFINITY)
          await Promise.all(this.builds)
          if (this.activeApply) await this.activeApply.catch(() => {})
          if (this.waits.has(end)) await (yieldUpload?.() ?? yieldTask())
        }
      }
      run().then(() => end(), end)
    })
  }

  /**
   * Start builds within the task budget. `budget` means dispatchable work remains for another
   * task; `full` means the in-flight cap holds it, and completions will schedule the next flush.
   * During an apply, builds keep the workers busy, but nothing touches the compiler.
   */
  private dispatch(
    started: number,
    budgetMs: number,
    capped: boolean,
    duringApply = false,
  ): 'budget' | 'full' | false {
    for (const [id, requestedRows] of this.pending) {
      // Row slices of a node build together, so they land and publish as one batch.
      const flying = this.inFlight.get(id)
      if (flying && (!flying.rows || !requestedRows)) continue
      const waiting = this.ready.get(id)
      // Only further row slices may build while a node's earlier result awaits publication.
      if (waiting && (!waiting.rows || !requestedRows)) continue
      if (this.flying >= MAX_IN_FLIGHT) return 'full'
      if (performance.now() - started >= budgetMs) return 'budget'
      if (capped && this.ready.size >= 128) return 'full'
      const node = this.document.transient.standing(id)
      // Also one that stands: it is drawn as held, and is asked again when nothing is.
      if (this.previewing && node) this.posed.add(id)
      let told: unknown
      if (this.readers.has(id)) {
        try {
          // One that may no longer be drawn is taken away, whatever it is made from.
          if (node && this.adapter.owns(node)) told = this.read(() => this.adapter.inputs?.(node))
        } catch {
          // The build says what is wrong.
        }
        if (!node || (told && sameInputs(this.made.get(id), told))) {
          this.readers.delete(id)
          this.pending.delete(id)
          if (!node) this.generations.delete(id)
          this.adapter.stood?.(id)
          continue
        }
      }
      let rows = requestedRows
      // A main-thread build is one task, so its slice stays small. A worker slice costs the main
      // thread only its upload, and small slices made a 40k-row node a thousand round trips.
      const slice = this.compiler.workers ? WORKER_ROW_SLICE : 32
      const sliced =
        isElementNode(node) &&
        !!node.placements &&
        (rows?.size ?? node.placements.rows.length) > slice
      // A full rebuild of a sliced node first removes its pages: never in the middle of an apply.
      if (sliced && rows === null && duringApply) continue
      this.pending.delete(id)
      this.readers.delete(id)
      if (sliced && isElementNode(node) && node.placements) {
        if (rows === null && !this.loading) this.fullRebuilds.add(id)
        if (rows === null && this.loading) {
          const keys = this.compiler.identity.nodes.get(id)
          if (keys?.size)
            this.compiler.apply({
              revision: this.document.revision(),
              remove: [...keys],
              upsert: [],
            })
          this.rowAddresses.delete(id)
          this.compiler.notifyOwnership()
        }
        const remaining = rows ?? new Set(node.placements.rows.keys())
        rows = new Set<number>()
        for (const row of remaining) {
          rows.add(row)
          remaining.delete(row)
          if (rows.size === slice) break
        }
        if (remaining.size) this.pending.set(id, remaining)
      }
      const revision = this.document.revision()
      const generation = this.generations.get(id)
      try {
        const built =
          node && this.adapter.owns(node)
            ? this.read(() => {
                const slice = rows ? [...rows] : undefined
                return this.adapter.build(node, slice, rows ? undefined : told, this.atOnce)
              })
            : undefined
        if (built instanceof Promise) {
          const ticket = {}
          let builds = this.inFlight.get(id)
          if (!builds) {
            builds = { tickets: new Set(), rows: !!rows }
            this.inFlight.set(id, builds)
          }
          builds.tickets.add(ticket)
          this.flying++
          const finish = (result: { built?: CompilerBuild; error?: unknown }) => {
            const current = this.inFlight.get(id)
            if (this.disposed || !current?.tickets.delete(ticket)) return
            this.flying--
            if (!current.tickets.size) this.inFlight.delete(id)
            const moved = revision.sequence !== this.document.revision().sequence
            if (
              generation !== this.generations.get(id) ||
              !this.compiler.accepts(revision) ||
              (moved && result.error !== undefined) ||
              (result.error instanceof Error && result.error.name === 'StaleWorkerResultError')
            )
              this.dirty(id, rows ?? undefined)
            else this.addReady(id, rows, revision, result)
            if (this.landing && !this.flying) {
              this.landing = false
              queueMicrotask(() => this.publishStep())
            }
            this.schedule()
            this.adapter.wake?.()
          }
          const task = built.then(
            (built) => finish({ built }),
            (error) => finish({ error }),
          )
          this.builds.add(task)
          void task.finally(() => this.builds.delete(task))
          continue
        }
        this.addReady(id, rows, revision, { built })
      } catch (error) {
        this.addReady(id, rows, revision, { error })
      }
    }
    return false
  }

  /** Row slices of one node accumulate into one publication. */
  private addReady(
    id: AnyNodeId,
    rows: Set<number> | null,
    revision: Revision,
    result: { built?: CompilerBuild; error?: unknown },
  ): void {
    if (result.built) {
      this.read(() => this.adapter.ready?.(id))
      this.depend(id, result.built.dependencies)
    }
    if (
      (result.built || result.error !== undefined) &&
      (this.document.isPartialLoad || revision.sequence < this.arrived)
    ) {
      const build = { rows: rows ? [...rows] : undefined, inputs: result.built?.inputs }
      const builds = rows ? this.provisional.get(id) : undefined
      if (builds) builds.push(build)
      else if (builds !== null) this.provisional.set(id, [build])
    }
    if (!this.ready.size) this.readySince = performance.now()
    const previous = this.ready.get(id)
    if (!previous?.rows || !rows) {
      this.ready.set(id, { rows, revision, ...result })
      return
    }
    for (const row of rows) previous.rows.add(row)
    if (previous.error !== undefined || !previous.built) return
    if (!result.built) {
      previous.built = undefined
      previous.error = result.error
      return
    }
    previous.built = {
      primitives: [...previous.built.primitives, ...result.built.primitives],
      dependencies: [...previous.built.dependencies, ...result.built.dependencies],
    }
  }

  private depend(id: AnyNodeId, dependencies: readonly string[]): void {
    if (!dependencies.length) return
    const own = this.dependencies.get(id)
    if (own) for (const dep of dependencies) own.add(dep)
    else this.dependencies.set(id, new Set(dependencies))
    for (const dep of dependencies) {
      let users = this.dependents.get(dep)
      if (!users) {
        users = new Set()
        this.dependents.set(dep, users)
      }
      users.add(id)
    }
  }

  /**
   * What the hand has just changed is built as soon as its event is over, not in the middle of the
   * frame that follows, and published as soon as all of it is there: a small change is in that frame.
   */
  private ahead(): void {
    if (this.aheadAsked || !this.pending.size) return
    this.aheadAsked = true
    queueMicrotask(async () => {
      this.aheadAsked = false
      if (this.disposed || this.adapter.continueOnTasks?.() === false) return
      try {
        this.atOnce = this.previewing || this.heldAt === this.document.revision().sequence
        // What goes to a worker goes first, to be done there while the rest is built here.
        const asked = [...this.pending].map(([id, rows]) => [this.costOf(id), id, rows] as const)
        this.pending.clear()
        for (const [, id, rows] of asked.sort(([a], [b]) => b - a)) this.pending.set(id, rows)
        if (this.atOnce) this.deadline = performance.now() + HAND_STEP_MS
        await this.flush(this.atOnce ? HAND_STEP_MS : undefined)
        if (this.flying) this.landing = true
        else this.publishStep()
      } catch {
        this.adapter.wake?.()
      } finally {
        this.deadline = Number.POSITIVE_INFINITY
      }
    })
  }

  private costOf(id: AnyNodeId): number {
    const node = this.document.transient.standing(id)
    return (node && this.adapter.cost?.(node)) ?? 0
  }

  private publishStep(): void {
    if (!this.disposed && this.ready.size) void this.flush().catch(() => this.adapter.wake?.())
  }

  /** Continue on a task, not a frame: rendering interleaves, but idle time is not lost. */
  private schedule(delayMs = 0): void {
    if (this.disposed || this.adapter.continueOnTasks?.() === false) return
    const due = performance.now() + delayMs
    if (this.scheduledAt !== undefined && this.scheduledAt <= due) return
    this.scheduledAt = due
    const run = () => {
      if (this.scheduledAt !== due) return
      this.scheduledAt = undefined
      if (!this.disposed && this.adapter.continueOnTasks?.() !== false)
        void this.flush().catch(() => this.adapter.wake?.())
    }
    if (delayMs > 0) setTimeout(run, delayMs)
    else postTask(run)
  }

  /** Callers during an apply share it: a resolved flush means that publication finished. */
  flush(budgetMs = 6, drain = false): Promise<void> {
    if (this.applying && this.activeFlush) {
      // An apply spans several tasks and frames: keep the workers fed meanwhile.
      const more = this.dispatch(
        performance.now(),
        budgetMs,
        !this.compiler.workers && this.loading,
        true,
      )
      if (more === 'budget') this.schedule()
      return this.activeFlush
    }
    const flush = this.flushOnce(budgetMs, drain).finally(() => {
      if (this.activeFlush === flush) this.activeFlush = undefined
      if (!this.pendingCount) this.atOnce = false
      this.goOn()
    })
    this.activeFlush = flush
    return flush
  }

  private async flushOnce(budgetMs: number, drain: boolean): Promise<void> {
    const { refused } = this
    this.refused = undefined
    if (refused) throw refused
    if (this.applying) return
    if (!this.pending.size && !this.ready.size) {
      if (!this.flying) this.recheck(performance.now(), budgetMs)
      return
    }
    const allowSuspended = this.adapter.continueOnTasks?.() === false
    const canContinue = () =>
      !this.disposed && (allowSuspended || this.adapter.continueOnTasks?.() !== false)
    // Held geometry survives the packets of a load, never an edit. A packet that touches what
    // it read replaces it through its dependents, as it would once published.
    const { sequence } = this.document.revision()
    for (const [id, result] of this.ready)
      if (
        !this.compiler.accepts(result.revision) ||
        // What failed may only have been missing.
        (result.error !== undefined && result.revision.sequence !== sequence)
      )
        this.dirty(id, result.rows ?? undefined)
    const started = performance.now()
    // Without workers every build is synchronous: keep each apply small.
    const capped = !this.compiler.workers && this.loading && !drain
    const more = this.dispatch(started, Math.min(budgetMs, this.deadline - started), capped)
    if (!this.ready.size) {
      if (more === 'budget') this.schedule()
      // Every reader stands as it is drawn: whoever waits for the compiler hears it is done.
      else if (!this.pendingCount) this.adapter.wake?.()
      return
    }
    // An edit (including undo) replaces all affected geometry in one publication.
    if (!this.loading && (this.pending.size || this.inFlight.size)) {
      if (more === 'budget') this.schedule()
      return
    }
    if (performance.now() >= this.deadline) {
      this.schedule()
      return
    }
    // Worker results publish together: an apply rebuilds every page it touches as new meshes
    // (and new pipelines), so publishing results one by one rebuilds the same filling pages.
    if (!capped && !allowSuspended && (this.inFlight.size || more)) {
      const waited = performance.now() - this.readySince
      if (waited < BATCH_WAIT_MS) {
        this.schedule(more === 'budget' ? 0 : BATCH_WAIT_MS - waited)
        return
      }
    }
    const remove: string[] = [],
      upsert: CompilerPrimitive[] = []
    const dependencies = new Map<string, readonly string[]>()
    const pending = new Map<AnyNodeId, Set<number> | null>()
    const builds = new Map<AnyNodeId, CompilerBuild>()
    const versions = new Map<AnyNodeId, number | undefined>()
    const errors = new Map<AnyNodeId, unknown>()
    const inputs = new Map<AnyNodeId, unknown>()
    let primitiveCount = 0
    let fallbackCount = 0
    const limit = this.loading && !drain ? (capped ? 128 : PUBLISH_PRIMITIVES) : Infinity
    for (const [id, result] of this.ready) {
      if (result.error !== undefined && ++fallbackCount > 32 && this.loading && !drain) break
      if (pending.size && primitiveCount + (result.built?.primitives.length ?? 0) > limit) break
      this.ready.delete(id)
      versions.set(id, this.generations.get(id))
      // Edit slices are prepared incrementally, but replace the old node only at publication.
      pending.set(id, this.fullRebuilds.delete(id) ? null : result.rows)
      if (!result.rows) inputs.set(id, result.built?.inputs)
      if (result.built) builds.set(id, result.built)
      else errors.set(id, result.error)
      primitiveCount += result.built?.primitives.length ?? 0
      if (capped && pending.size >= 128) break
    }
    // Results left over have waited their batch window already: they publish next, not later.
    if (!this.ready.size) this.readySince = performance.now()
    const replacing = [...builds.keys()].some(
      (id) => !this.compiler.identity.nodes.has(id) && this.compiler.registry?.nodes.has(id),
    )
    const released = [...pending.keys()].some(
      (id) => this.compiler.identity.nodes.has(id) && !builds.has(id),
    )
    const failed = new Set<string>()
    const addressesAfter = new Map<string, Map<number, string> | undefined>()
    for (const [id, rows] of pending) {
      const node = this.document.transient.standing(id)
      const keys = this.compiler.identity.nodes.get(id)
      const drawn = !rows && !!keys && this.drawn(keys, builds.get(id))
      if (rows && isElementNode(node)) {
        for (const index of rows) {
          const address = this.rowAddresses.get(id)?.get(index)
          if (address)
            for (const key of this.compiler.identity.placements.get(address) ?? []) remove.push(key)
        }
      } else if (keys && !drawn) remove.push(...keys)
      dependencies.set(id, [])
      if (!node || !this.adapter.owns(node)) {
        if (!node) this.compiler.islandNodes.delete(id)
        addressesAfter.set(id, undefined)
        continue
      }
      try {
        if (errors.has(id)) throw errors.get(id)
        const built = builds.get(id)!
        if (!drawn) upsert.push(...built.primitives)
        dependencies.set(
          id,
          rows ? [...(this.dependencies.get(id) ?? []), ...built.dependencies] : built.dependencies,
        )
        if (isElementNode(node)) {
          const addresses = rows ? new Map(this.rowAddresses.get(id)) : new Map<number, string>()
          for (const index of rows ?? node.placements?.rows.keys() ?? []) {
            const row = node.placements?.rows[index]
            if (row) addresses.set(index, `${id}#${row.placementId}`)
            else addresses.delete(index)
          }
          addressesAfter.set(id, addresses)
        }
      } catch (error) {
        failed.add(id)
        if (keys) remove.push(...keys)
      }
    }
    const applyingRevision = this.document.revision()
    this.applying = pending
    try {
      const patch = { revision: this.document.revision(), remove, upsert }
      const vertices = upsert.reduce((sum, { part }) => sum + part.positions.length / 3, 0)
      this.activeApply =
        this.compiler.workers && !(this.atOnce && vertices < HAND_VERTICES)
          ? this.compiler.applyAsync(patch, this.uploadYield, canContinue)
          : undefined
      const applied = this.activeApply ? await this.activeApply : this.compiler.apply(patch)
      if (!applied) {
        if (!this.disposed && applyingRevision.epoch === this.document.revision().epoch)
          for (const [id, rows] of pending) this.dirty(id, rows ?? undefined)
        this.adapter.wake?.()
        return
      }
    } catch (error) {
      if (this.disposed || applyingRevision.epoch !== this.document.revision().epoch) return
      if (
        applyingRevision !== this.document.revision() ||
        (error instanceof Error && error.name === 'StaleWorkerResultError')
      ) {
        for (const [id, rows] of pending) this.dirty(id, rows ?? undefined)
        this.adapter.wake?.()
        return
      }
      // A malformed builder must not prevent the viewer from drawing the island.
      for (const id of pending.keys()) failed.add(id)
      this.compiler.apply({
        revision: this.document.revision(),
        remove: [...pending.keys()].flatMap((id) => [
          ...(this.compiler.identity.nodes.get(id) ?? []),
        ]),
        upsert: [],
      })
    } finally {
      this.activeApply = undefined
      this.applying = undefined
    }
    for (const [id, addresses] of addressesAfter) {
      if (addresses && !failed.has(id)) this.rowAddresses.set(id, addresses)
      else this.rowAddresses.delete(id)
    }
    // A node asked for again meanwhile belongs to the build that follows, not to this one.
    const current = (id: AnyNodeId) => versions.get(id) === this.generations.get(id)
    for (const id of failed) {
      if (!current(id)) continue
      this.compiler.islandNodes.add(id)
      this.owned.delete(id)
      dependencies.set(id, [])
    }
    for (const [id, deps] of dependencies) {
      // A newer build of the node may be held already: what it read is kept beside this one's.
      if (current(id)) {
        for (const dep of this.dependencies.get(id) ?? []) {
          const users = this.dependents.get(dep)
          users?.delete(id)
          if (!users?.size) this.dependents.delete(dep)
        }
        this.dependencies.delete(id)
      }
      this.depend(id, deps)
    }
    let emptyChanged = false
    for (const id of pending.keys()) {
      const from = failed.has(id) ? undefined : inputs.get(id)
      if (from === undefined || !current(id)) this.made.delete(id)
      else this.made.set(id, from)
      if (!current(id) && !this.compiler.identity.nodes.has(id)) continue
      const empty =
        builds.has(id) &&
        !failed.has(id) &&
        !!this.document.transient.standing(id) &&
        !this.compiler.identity.nodes.has(id)
      if (empty !== this.compiler.emptyNodes.has(id)) {
        emptyChanged = true
        if (empty) this.compiler.emptyNodes.add(id)
        else this.compiler.emptyNodes.delete(id)
      }
    }
    if (emptyChanged || replacing || released || failed.size) this.compiler.notifyOwnership()
    for (const id of pending.keys())
      if (!this.document.transient.standing(id) && !this.isPending(id)) this.generations.delete(id)
    this.preview(false)
    if (this.pendingCount === 0) this.loading = false
    this.adapter.changed([...pending.keys()])
    if (this.pending.size || this.ready.size) {
      this.schedule()
      this.adapter.wake?.()
    }
  }

  private preview(rebuild = true): void {
    const { transforms = {}, overrides = {}, added = {} } = this.document.transient.shown()
    const seedIds = new Set([transforms, overrides, added].flatMap(Object.keys))
    const ids = new Set(seedIds)
    // Followers of transiently dragged datums are listed from the reverse index
    // without writing to the document. Compiled followers tint by address and
    // rigid followers translate via instance matrices; nothing rebuilds until commit.
    const intentPreview =
      seedIds.size > 0
        ? this.document.previewIntentFollowers(seedIds, new Map(Object.entries(overrides)))
        : { followers: new Set<string>(), rigid: new Map<string, [number, number, number]>() }
    const nextTinted = new Set<string>()
    for (const id of intentPreview.followers) {
      if (this.compiler.identity.nodes.has(id) || this.compiler.identity.addresses.has(id)) {
        this.compiler.setTint(id, INTENT_FOLLOWER_TINT)
        nextTinted.add(id)
      }
    }
    for (const id of this.tintedFollowers) {
      if (!nextTinted.has(id)) this.compiler.setTint(id, null)
    }
    this.tintedFollowers.clear()
    for (const id of nextTinted) this.tintedFollowers.add(id)

    const expand = (id: string) => {
      for (const child of this.dependents.get(id) ?? []) {
        if (ids.has(child)) continue
        ids.add(child)
        expand(child)
      }
    }
    for (const id of this.adapter.previewDependents?.(seedIds) ?? []) ids.add(id)
    for (const id of ids) expand(id)
    if (rebuild) {
      for (const id of new Set([...ids, ...this.transientIds])) {
        const node = this.document.transient.standing(id as AnyNodeId)
        const owns = !!node && this.adapter.owns(node)
        if (owns !== this.owned.has(id)) {
          if (owns) this.owned.add(id)
          else this.owned.delete(id)
          this.dirty(id as AnyNodeId)
          this.compiler.notifyOwnership()
        }
      }
      this.previewing = seedIds.size > 0
      for (const id of this.posed)
        if (!this.previewing || (this.transientIds.has(id) && !ids.has(id))) {
          this.posed.delete(id)
          this.reader(id)
        }
      this.transientIds.clear()
      for (const id of ids) this.transientIds.add(id)
      for (const id of this.shapePreviews) this.reader(id)
      this.shapePreviews.clear()
    }
    const previous = new Set(this.previewKeys)
    this.previewKeys.clear()
    const deltas = new Map<AnyNode, Matrix4 | null>()
    for (const id of ids) {
      const node = this.document.transient.standing(id as AnyNodeId)
      if (!node || !this.adapter.owns(node)) continue
      const shown = this.adapter.preview(node, seedIds, !rebuild)
      const delta = shown && 'delta' in shown ? shown.delta : shown
      if (rebuild && (!delta || delta !== shown)) this.shapePreviews.add(node.id)
      deltas.set(node, delta)
    }
    for (const [{ id, parentId }, moved] of deltas) {
      // What hangs on a part the edit changes is built and shown with it, never ahead of it. What is
      // moved on a part that stays follows the hand.
      let delta = moved
      for (
        let at = parentId;
        at && delta;
        at = this.document.transient.standing(at as AnyNodeId)?.parentId ?? null
      )
        if (seedIds.has(at) && this.shapePreviews.has(at)) delta = null
      if (moved && !delta && rebuild) this.shapePreviews.add(id)
      if (rebuild && this.shapePreviews.has(id)) this.reader(id)
      // With nothing held, what was drawn last stays until all of it is built: a pose taken now would
      // be from before the edit that follows.
      if (!seedIds.size) continue
      for (const key of this.compiler.identity.nodes.get(id) ?? []) {
        if (!delta) {
          // Until it is built anew it stays where the last step left it.
          if (rebuild && previous.delete(key)) this.previewKeys.add(key)
          continue
        }
        const slot = this.compiler.identity.slots.get(key)!
        this.compiler.preview(key, slot.primitive.matrix.clone().premultiply(delta))
        this.previewKeys.add(key)
        previous.delete(key)
      }
    }
    for (const [id, shift] of intentPreview.rigid) {
      if (ids.has(id)) continue
      const node = this.document.transient.standing(id as AnyNodeId)
      if (!node) continue
      const keys = this.compiler.identity.nodes.get(id)
      if (!keys?.size) continue
      const delta =
        this.adapter.previewDelta?.(node, shift) ??
        new Matrix4().makeTranslation(shift[0], shift[1], shift[2])
      for (const key of keys) {
        const slot = this.compiler.identity.slots.get(key)!
        this.compiler.preview(key, slot.primitive.matrix.clone().premultiply(delta))
        this.previewKeys.add(key)
        previous.delete(key)
      }
    }
    for (const key of previous) this.compiler.preview(key, null)
  }

  dispose(): void {
    this.disposed = true
    for (const end of this.waits) end(new Error('The viewer was closed'))
    this.made.clear()
    this.ready.clear()
    this.inFlight.clear()
    this.tintedFollowers.clear()
    this.flying = 0
    for (const stop of this.stops) stop()
    this.compiler.clear()
  }
}
