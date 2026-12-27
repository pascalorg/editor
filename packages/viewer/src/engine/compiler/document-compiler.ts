import type { DocumentCommit, Revision, SceneDocument } from '@pascal-app/core/document'
import { isElementNode } from '@pascal-app/core/element-class-names'
import type { AnyNode, AnyNodeId } from '@pascal-app/core/schema'
import { Matrix4 } from 'three'
import { postTask } from '../../lib/yield-task'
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
const WORKER_ROW_SLICE = 512

export type CompilerBuild = { primitives: CompilerPrimitive[]; dependencies: readonly string[] }
export type DocumentCompilerAdapter = {
  owns(node: AnyNode): boolean
  build(node: AnyNode, rows?: readonly number[]): CompilerBuild | Promise<CompilerBuild>
  preview(node: AnyNode, changed: ReadonlySet<string>, published: boolean): Matrix4 | null
  previewDependents?(ids: ReadonlySet<string>): Iterable<string>
  previewDelta?(node: AnyNode, delta: readonly [number, number, number]): Matrix4
  wake?(): void
  /** Whether work may continue on tasks between frames; frames and explicit flushes always run. */
  continueOnTasks?(): boolean
  reset?(): void
  ready?(id: AnyNodeId): void
  changed(ids: readonly AnyNodeId[]): void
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
  private applying = false
  private uploadYield?: () => Promise<void>
  private activeApply?: Promise<boolean>
  private readonly builds = new Set<Promise<void>>()
  /** Builds per node. Row slices of one node may be in flight together; a full build is alone. */
  private readonly inFlight = new Map<AnyNodeId, { tickets: Set<object>; rows: boolean }>()
  private flying = 0
  private readonly ready = new Map<
    AnyNodeId,
    { rows: Set<number> | null; revision: Revision; built?: CompilerBuild; error?: unknown }
  >()
  private readonly stops: (() => void)[]
  private readySince = 0
  private scheduledAt?: number
  private activeFlush?: Promise<void>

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
      document.transient.subscribe(() => this.preview()),
    ]
  }

  private dirty(id: AnyNodeId, rows?: Set<number>): void {
    this.schedule()
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
    const ready = this.ready.get(id)
    if (ready) {
      this.ready.delete(id)
      rows = rows && ready.rows ? new Set([...rows, ...ready.rows]) : undefined
    }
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
    this.compiler.expectRevision(commit.revision)
    if (commit.kind === 'load' && commit.base.epoch !== commit.revision.epoch) {
      this.inFlight.clear()
      this.flying = 0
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
      const node = this.document.get(id)
      // A failure belongs to the attempted input. Editing it is a fresh attempt.
      if (this.compiler.islandNodes.delete(id)) ownershipChanged = true
      const owns = !!node && this.adapter.owns(node)
      if (owns !== this.owned.has(id)) ownershipChanged = true
      if (owns) this.owned.add(id)
      else this.owned.delete(id)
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
    const updates = new Map(commit.patch.nodeUpdates.map((update) => [update.id, update]))
    const seen = new Set<string>()
    const invalidate = (id: AnyNodeId) => {
      if (seen.has(id)) return
      seen.add(id)
      const node = this.document.get(id)
      if (node && this.adapter.owns(node)) {
        const update = updates.get(id)
        const fields = update ? Object.keys(update.data) : []
        const rows =
          fields.length && fields.every((key) => /^placements\.rows\.\d+$/.test(key))
            ? new Set(fields.map((key) => Number(key.split('.')[2])))
            : undefined
        this.dirty(id, rows)
      } else if (
        this.compiler.identity.nodes.has(id) ||
        this.compiler.emptyNodes.has(id) ||
        this.dependencies.has(id) ||
        this.compiler.islandNodes.has(id)
      )
        this.dirty(id)
      const update = updates.get(id)
      if (
        (node?.type === 'level' || node?.type === 'building' || node?.type === 'site') &&
        (!update ||
          [...Object.keys(update.data), ...(update.removeFields ?? [])].every(
            (key) => key === 'children' || key === 'name',
          ))
      )
        return
      for (const user of this.dependents.get(id) ?? []) invalidate(user as AnyNodeId)
    }
    for (const id of commit.changedIds) invalidate(id)
    for (const { id } of commit.patch.materialChanges)
      for (const user of this.dependents.get(`material:${id}`) ?? []) invalidate(user as AnyNodeId)
    if (commit.patch.pluginInstallState) this.invalidateAll()
  }

  invalidateNode(id: AnyNodeId): void {
    // Hosts and their cutters may depend on each other.
    const affected = new Set<string>([id])
    for (const key of affected) {
      this.dirty(key as AnyNodeId)
      for (const dependent of this.dependents.get(key) ?? []) affected.add(dependent)
    }
  }

  invalidateAll(): void {
    for (const node of this.document.query({}))
      if (this.adapter.owns(node) || this.compiler.identity.nodes.has(node.id)) this.dirty(node.id)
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
      applying: this.applying,
      scheduled: this.scheduledAt !== undefined,
    }
  }

  isPending(id: AnyNodeId) {
    return this.pending.has(id) || this.inFlight.has(id) || this.ready.has(id)
  }

  get pendingCount(): number {
    return this.pending.size + this.inFlight.size + this.ready.size + Number(this.applying)
  }

  async settle(yieldUpload?: () => Promise<void>): Promise<void> {
    this.uploadYield = yieldUpload
    try {
      while (!this.disposed && this.pendingCount) {
        await this.flush(Number.POSITIVE_INFINITY)
        await Promise.all(this.builds)
        if (this.activeApply) await this.activeApply.catch(() => {})
        await (yieldUpload?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 0)))
      }
    } finally {
      this.uploadYield = undefined
    }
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
      const node = this.document.get(id)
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
      // Resolving inputs can itself notify dependents. Capture the ticket before
      // calling the adapter so a replacement never waits behind its own stale result.
      const generation = this.generations.get(id)
      try {
        const built =
          node && this.adapter.owns(node)
            ? this.adapter.build(node, rows ? [...rows] : undefined)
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
            if (
              generation !== this.generations.get(id) ||
              revision.epoch !== this.document.revision().epoch ||
              revision.sequence !== this.document.revision().sequence ||
              (result.error instanceof Error && result.error.name === 'StaleWorkerResultError')
            )
              this.dirty(id, rows ?? undefined)
            else this.addReady(id, rows, revision, result)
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
        if (generation === this.generations.get(id)) this.addReady(id, rows, revision, { built })
      } catch (error) {
        if (generation === this.generations.get(id)) this.addReady(id, rows, revision, { error })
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
    if (result.built) this.adapter.ready?.(id)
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
    })
    this.activeFlush = flush
    return flush
  }

  private async flushOnce(budgetMs: number, drain: boolean): Promise<void> {
    if (this.applying) return
    if (!this.pending.size && !this.ready.size) return
    const allowSuspended = this.adapter.continueOnTasks?.() === false
    const canContinue = () =>
      !this.disposed && (allowSuspended || this.adapter.continueOnTasks?.() !== false)
    // Results retain the document stamp they were built against, including dependencies that
    // have not been published yet. Never relabel held geometry with a newer revision.
    for (const [id, result] of this.ready) {
      const current = this.document.revision()
      if (result.revision.epoch !== current.epoch || result.revision.sequence !== current.sequence)
        this.dirty(id, result.rows ?? undefined)
    }
    const started = performance.now()
    // Without workers every build is synchronous: keep each apply small.
    const capped = !this.compiler.workers && this.loading && !drain
    const more = this.dispatch(started, budgetMs, capped)
    if (!this.ready.size) {
      if (more === 'budget') this.schedule()
      return
    }
    // An edit (including undo) replaces all affected geometry in one publication.
    if (!this.loading && (this.pending.size || this.inFlight.size)) {
      if (more === 'budget') this.schedule()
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
    const errors = new Map<AnyNodeId, unknown>()
    let primitiveCount = 0
    let fallbackCount = 0
    const limit = this.loading && !drain ? (capped ? 128 : PUBLISH_PRIMITIVES) : Infinity
    for (const [id, result] of this.ready) {
      if (result.error !== undefined && ++fallbackCount > 32 && this.loading && !drain) break
      if (pending.size && primitiveCount + (result.built?.primitives.length ?? 0) > limit) break
      this.ready.delete(id)
      // Edit slices are prepared incrementally, but replace the old node only at publication.
      pending.set(id, this.fullRebuilds.delete(id) ? null : result.rows)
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
      const node = this.document.get(id)
      const keys = this.compiler.identity.nodes.get(id)
      if (rows && isElementNode(node)) {
        for (const index of rows) {
          const address = this.rowAddresses.get(id)?.get(index)
          if (address)
            for (const key of this.compiler.identity.placements.get(address) ?? []) remove.push(key)
        }
      } else if (keys) remove.push(...keys)
      dependencies.set(id, [])
      if (!node || !this.adapter.owns(node)) {
        if (!node) this.compiler.islandNodes.delete(id)
        addressesAfter.set(id, undefined)
        continue
      }
      try {
        if (errors.has(id)) throw errors.get(id)
        const built = builds.get(id)!
        upsert.push(...built.primitives)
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
    this.applying = true
    try {
      const patch = { revision: this.document.revision(), remove, upsert }
      this.activeApply = this.compiler.workers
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
      this.applying = false
    }
    for (const [id, addresses] of addressesAfter) {
      if (addresses && !failed.has(id)) this.rowAddresses.set(id, addresses)
      else this.rowAddresses.delete(id)
    }
    for (const id of failed) {
      this.compiler.islandNodes.add(id)
      this.owned.delete(id)
      dependencies.set(id, [])
    }
    for (const [id, deps] of dependencies) {
      for (const dep of this.dependencies.get(id) ?? []) {
        const users = this.dependents.get(dep)
        users?.delete(id)
        if (!users?.size) this.dependents.delete(dep)
      }
      if (deps.length) this.dependencies.set(id, new Set(deps))
      else this.dependencies.delete(id)
      for (const dep of deps) {
        let users = this.dependents.get(dep)
        if (!users) {
          users = new Set()
          this.dependents.set(dep, users)
        }
        users.add(id)
      }
    }
    let emptyChanged = false
    for (const id of pending.keys()) {
      const empty =
        builds.has(id) &&
        !failed.has(id) &&
        !!this.document.get(id) &&
        !this.compiler.identity.nodes.has(id)
      if (empty !== this.compiler.emptyNodes.has(id)) {
        emptyChanged = true
        if (empty) this.compiler.emptyNodes.add(id)
        else this.compiler.emptyNodes.delete(id)
      }
    }
    if (emptyChanged || replacing || released || failed.size) this.compiler.notifyOwnership()
    this.preview(false)
    if (this.pendingCount === 0) this.loading = false
    this.adapter.changed([...pending.keys()])
    if (this.pending.size || this.ready.size) {
      this.schedule()
      this.adapter.wake?.()
    }
  }

  private preview(rebuild = true): void {
    const ids = new Set<string>()
    const seedIds = new Set<string>()
    const mergedOverrides = new Map<string, Record<string, unknown>>()
    for (const [, preview] of this.document.transient.entries()) {
      for (const id of Object.keys(preview.transforms ?? {})) {
        ids.add(id)
        seedIds.add(id)
      }
      for (const [id, patch] of Object.entries(preview.overrides ?? {})) {
        ids.add(id)
        seedIds.add(id)
        const existing = mergedOverrides.get(id)
        mergedOverrides.set(id, existing ? { ...existing, ...patch } : { ...patch })
      }
    }
    // Followers of transiently dragged datums are listed from the reverse index
    // without writing to the document. Compiled followers tint by address and
    // rigid followers translate via instance matrices; nothing rebuilds until commit.
    const intentPreview =
      seedIds.size > 0
        ? this.document.previewIntentFollowers(seedIds, mergedOverrides)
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
        const node = this.document.get(id as AnyNodeId)
        const owns = !!node && this.adapter.owns(node)
        if (owns !== this.owned.has(id)) {
          if (owns) this.owned.add(id)
          else this.owned.delete(id)
          this.dirty(id as AnyNodeId)
          this.compiler.notifyOwnership()
        }
      }
      this.transientIds.clear()
      for (const id of ids) this.transientIds.add(id)
      for (const id of this.shapePreviews) this.dirty(id)
      this.shapePreviews.clear()
    }
    const previous = new Set(this.previewKeys)
    this.previewKeys.clear()
    for (const id of ids) {
      const node = this.document.get(id as AnyNodeId)
      if (!node || !this.adapter.owns(node)) continue
      const delta = this.adapter.preview(node, seedIds, !rebuild)
      if (!delta) {
        if (rebuild) {
          this.dirty(node.id)
          this.shapePreviews.add(node.id)
        }
        continue
      }
      for (const key of this.compiler.identity.nodes.get(id) ?? []) {
        const slot = this.compiler.identity.slots.get(key)!
        this.compiler.preview(key, slot.primitive.matrix.clone().premultiply(delta))
        this.previewKeys.add(key)
        previous.delete(key)
      }
    }
    for (const [id, shift] of intentPreview.rigid) {
      if (ids.has(id)) continue
      const node = this.document.get(id as AnyNodeId)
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
    this.ready.clear()
    this.inFlight.clear()
    this.tintedFollowers.clear()
    this.flying = 0
    for (const stop of this.stops) stop()
    this.compiler.clear()
  }
}
