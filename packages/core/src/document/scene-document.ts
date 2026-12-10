import {
  BASELINE_FAMILY_VERSIONS,
  familyVersionFields,
  familyVersionsCurrent,
} from '../ingress/normalize-scene'
import { targetKey } from '../intent/bindings'
import { datumFeatures } from '../intent/datums'
import { derivedParts, mergeAuthoredParts } from '../intent/derived'
import { resolveAllSteps, retainIntentIndexes } from '../intent/graph'
import { authoredHistoryPatch } from '../intent/history'
import {
  type IntentFollowerPreview,
  type IntentReader,
  listIntentFollowers,
  previewIntentFollowers,
  validateBindings,
} from '../intent/resolver'
import { settleIntent } from '../intent/settlement'
import { preparePlacementTable } from '../lib/placement-table'
import { randomId } from '../lib/random-id'
import { validateAffectedElementRelations } from '../registry/validate-relations'
import type { NodePredicate } from '../runtime/dependencies'
import type { Collection, CollectionId } from '../schema/collections'
import { isElementNode } from '../schema/element-classes'
import type { SceneMaterial, SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { validatePortLinkChanges } from '../services/port-links'
import type { SceneSnapshot } from '../store/history-control'
import {
  readSceneNodeField,
  SCENE_IMAGE_FIELD,
  withSceneNodeBuildImages,
} from '../store/scene-annotations'
import type { SceneNodePatch } from '../store/use-scene'
import { DocumentHistory } from './history'
import { HistoryView, materializeNodes } from './history-view'
import { add, DocumentIndexes, remove } from './indexes'
import { NodeOrder, type OrderPosition, type OrderRoot, orderArray } from './order'
import { DocumentTransient } from './transient'
import type {
  CommitKind,
  CommitMeta,
  DocumentCommit,
  DocumentPatch,
  DocumentReader,
  DocumentTx,
  Revision,
} from './types'
import {
  childrenOf,
  copyLoadValue,
  equal,
  freeze,
  nodeFields,
  own,
  readonlySet,
  shareEqual,
  updateFields,
} from './values'

type NodeWrite = {
  before?: AnyNode
  after?: AnyNode
  forward?: SceneNodePatch
  inverse?: SceneNodePatch
}
type ValueWrite<T> = { before?: T; after?: T }
type PluginState = { installedPlugins: string[]; explicit: boolean }
type Transaction = {
  nodes: Map<AnyNodeId, NodeWrite>
  collections: Map<CollectionId, ValueWrite<Collection>>
  materials: Map<SceneMaterialId, ValueWrite<SceneMaterial>>
  orders: Map<
    AnyNodeId | null,
    Map<AnyNodeId, { before: OrderPosition | null; after: OrderPosition | null }>
  >
  plugins?: { before: PluginState; after: PluginState }
  topology: Set<AnyNodeId>
  undo: (() => void)[]
  writes: number
  failure?: { error: unknown }
  tx: DocumentTx
  settlement?: {
    meta: CommitMeta
    id: string
    base: Revision
    revision: Revision
    kind: CommitKind
  }
  flushing?: boolean
}
const emptyPatch = (): DocumentPatch => ({
  nodeCreates: [],
  nodeDeletes: [],
  nodeUpdates: [],
  materialChanges: [],
})

export class RevisionConflictError extends Error {
  constructor(
    readonly expected: Revision,
    readonly actual: Revision,
  ) {
    super(
      `Revision conflict: expected ${expected.epoch}:${expected.sequence}, current ${actual.epoch}:${actual.sequence}`,
    )
    this.name = 'RevisionConflictError'
  }
}

/** Plain synchronous document. Edits never enumerate the complete scene. */
export class SceneDocument implements DocumentReader {
  private nodes = new Map<AnyNodeId, AnyNode>()
  private collections = new Map<CollectionId, Collection>()
  private materials = new Map<SceneMaterialId, SceneMaterial>()
  private orders = new Map<AnyNodeId | null, NodeOrder>()
  private readonly views = new WeakMap<AnyNode, { root: OrderRoot; node: AnyNode }>()
  private plugins: PluginState = freeze({ installedPlugins: [], explicit: false })
  private currentRevision: Revision = freeze({ epoch: randomId(), sequence: 0 })
  private cachedSnapshot?: SceneSnapshot
  private cachedView?: SceneSnapshot
  private readonly publicViews = new WeakMap<SceneSnapshot, SceneSnapshot>()
  private viewedState?: Transaction
  private viewedWrites = -1
  private viewedRevision?: Revision
  private historyView = HistoryView.fromSnapshot(
    {
      ...familyVersionFields(),
      nodes: {},
      rootNodeIds: [],
      collections: {},
      materials: {},
      installedPlugins: [],
    },
    () => this.diagnostics.nodeEnumerations++,
  )
  private active?: Transaction
  private disposed = false
  private notifying = false
  private indexes = new DocumentIndexes(this.nodes, (id) => this.children(id))
  private readonly listeners = new Set<(commit: DocumentCommit) => void>()
  private readonly nodeListeners = new Map<AnyNodeId, Set<(node: AnyNode | undefined) => void>>()
  private readonly kindListeners = new Map<string, Set<(commit: DocumentCommit) => void>>()
  private readonly replaySettlers = new Set<(commit: DocumentCommit, tx: DocumentTx) => void>()
  private readonly settlers = new Set<(commit: DocumentCommit, tx: DocumentTx) => void>()
  private stopIntentSettler?: () => void
  readonly history: DocumentHistory
  readonly transient: DocumentTransient
  /** Whole-record reads and explicit snapshots are counted separately from indexed work. */
  readonly diagnostics = {
    nodeEnumerations: 0,
    nodeWrites: 0,
    snapshots: 0,
    orderWrites: 0,
    validations: 0,
    elementValidationPasses: 0,
    intentSettlements: 0,
    intentDrift: 0,
  }

  constructor(
    snapshot?: SceneSnapshot,
    private readonly options: { replica?: boolean } = {},
  ) {
    this.history = new DocumentHistory(
      (patches, kind, returning) => {
        const captured: DocumentPatch[] = []
        this.run(
          { origin: 'local', history: 'ignore' },
          () => {
            for (const [index, patch] of patches.entries()) {
              captured.push(this.capturePatchAnnotations(returning[index]!))
              this.writePatch(patch, true, returning[index])
            }
          },
          false,
          kind,
        )
        return captured
      },
      () => this.assertIdle(),
      (notify) => {
        const previous = this.notifying
        this.notifying = true
        try {
          notify()
        } finally {
          this.notifying = previous
        }
      },
    )
    this.transient = new DocumentTransient(() => this.assertAlive())
    this.registerIntentSettler()
    if (snapshot) this.load(snapshot)
  }
  private assertAlive(): void {
    if (this.disposed) throw new Error('Scene document is disposed')
  }
  private assertIdle(): void {
    this.assertAlive()
    if (this.active || this.notifying)
      throw new Error('A document transaction or notification is active')
  }
  revision(): Revision {
    return this.currentRevision
  }
  get(id: AnyNodeId): AnyNode | undefined {
    const raw = this.nodes.get(id)
    if (!raw) return raw
    if ('children' in raw && !Array.isArray(raw.children)) return raw
    const root = this.orders.get(id)?.root
    if (!Object.hasOwn(raw, 'children') && !root) return raw
    const cached = this.views.get(raw)
    if (cached && cached.root === root) return cached.node
    const node = Object.freeze({
      ...raw,
      get children() {
        return orderArray(root)
      },
    }) as AnyNode
    this.views.set(raw, { root, node })
    return node
  }
  getCollection(id: CollectionId): Collection | undefined {
    return this.collections.get(id)
  }
  getMaterial(id: SceneMaterialId): SceneMaterial | undefined {
    return this.materials.get(id)
  }
  installedPlugins(): readonly string[] {
    return this.plugins.installedPlugins
  }
  roots(): readonly AnyNodeId[] {
    return orderArray(this.orders.get(null)?.root)
  }
  children(id: AnyNodeId): readonly AnyNodeId[] {
    return orderArray(this.orders.get(id)?.root)
  }
  private selected(ids: Iterable<AnyNodeId>): readonly AnyNode[] {
    return freeze(Array.from(ids, (id) => this.get(id)).filter((node): node is AnyNode => !!node))
  }
  get nodeCount(): number {
    return this.nodes.size
  }

  hasElements(): boolean {
    return this.indexes.elementCount > 0
  }
  hasKind(type: string): boolean {
    return (this.indexes.kind.get(type)?.size ?? 0) > 0
  }
  byKind(type: string): readonly AnyNode[] {
    return this.selected(this.indexes.kind.get(type) ?? [])
  }
  byParent(id: AnyNodeId | null): readonly AnyNode[] {
    return this.selected(this.indexes.parent.get(id) ?? [])
  }
  byLevel(id: AnyNodeId | null): readonly AnyNode[] {
    this.indexes.flushLevels()
    return this.selected(this.indexes.level.get(id) ?? [])
  }
  byHost(id: AnyNodeId): readonly AnyNode[] {
    return this.selected(this.indexes.byHost.get(id) ?? [])
  }
  byType(id: AnyNodeId): readonly AnyNode[] {
    return this.selected(this.indexes.byType.get(id) ?? [])
  }
  byAssembly(id: AnyNodeId): readonly AnyNode[] {
    return this.selected(this.indexes.byAssembly.get(id) ?? [])
  }
  byCollection(id: CollectionId): readonly AnyNode[] {
    return this.selected(this.indexes.collection.get(id) ?? [])
  }
  /** Read-only follower lookup from the reverse index without writing to the document. */
  intentFollowers(changedIds: Iterable<string>): Set<string> {
    return listIntentFollowers(this.intentReader(), changedIds)
  }
  /** Read-only follower lookup + rigid translation deltas for transient datum overrides. */
  previewIntentFollowers(
    changedIds: Iterable<string>,
    overrides: ReadonlyMap<string, Record<string, unknown>>,
  ): IntentFollowerPreview {
    return previewIntentFollowers(this.intentReader(), changedIds, overrides)
  }
  query(predicate: NodePredicate): readonly AnyNode[] {
    const { type, parentId } = predicate
    const kinds = typeof type === 'string' || !type ? undefined : new Set(type)
    const candidates =
      parentId !== undefined
        ? this.byParent(parentId as AnyNodeId | null)
        : typeof type === 'string'
          ? this.byKind(type)
          : type
            ? this.selected(
                new Set(type.flatMap((kind) => [...(this.indexes.kind.get(kind) ?? [])])),
              )
            : Array.from(this.nodes.keys(), (id) => this.get(id)!)
    return freeze(
      Array.from(candidates).filter(
        (node) =>
          type === undefined ||
          (typeof type === 'string' ? node.type === type : kinds!.has(node.type)),
      ),
    )
  }
  /** Current immutable scene; all whole-map consumers share its plain nodes record. */
  view(): SceneSnapshot {
    const retained = this.retainedView()
    let view = this.publicViews.get(retained)
    if (!view) {
      view = {
        ...retained,
        get nodes() {
          return materializeNodes(retained.nodes)
        },
      }
      this.publicViews.set(retained, view)
    }
    return view
  }
  /** @internal Lazy transaction/history boundary for indexed reads by the store facade. */
  retainedView(): SceneSnapshot {
    this.assertAlive()
    const state = this.active
    if (
      this.cachedView &&
      this.viewedState === state &&
      this.viewedWrites === (state?.writes ?? -1) &&
      this.viewedRevision === this.currentRevision
    )
      return this.cachedView
    let view = this.historyView
    if (state) {
      for (const id of new Set([...state.nodes.keys(), ...state.topology]))
        view = view.set(`nodes:${id}`, this.get(id))
      for (const [id, write] of state.collections) view = view.set(`collections:${id}`, write.after)
      for (const [id, write] of state.materials) view = view.set(`materials:${id}`, write.after)
      if (state.orders.has(null)) {
        const root = this.orders.get(null)?.root
        view = view.set('scene:rootNodeIds', () => orderArray(root))
      }
      if (state.plugins) {
        view = view.set('scene:installedPlugins', this.plugins.installedPlugins)
        view = view.set('scene:hasExplicitPluginInstallState', this.plugins.explicit)
      }
    }
    const next = view.view()
    const previous = this.cachedView
    if (previous && state) {
      if (
        ![...state.nodes.keys(), ...state.topology].some(
          (id) => previous.nodes[id] !== this.get(id),
        )
      )
        next.nodes = previous.nodes
      if (![...state.collections].some(([id, write]) => previous.collections[id] !== write.after))
        next.collections = previous.collections
      if (![...state.materials].some(([id, write]) => previous.materials[id] !== write.after))
        next.materials = previous.materials
      if (!state.orders.has(null))
        Object.defineProperty(next, 'rootNodeIds', {
          get: () => previous.rootNodeIds,
          enumerable: true,
        })
      if (!state.plugins) next.installedPlugins = previous.installedPlugins
    }
    this.cachedView = next
    this.viewedState = state
    this.viewedWrites = state?.writes ?? -1
    this.viewedRevision = this.currentRevision
    return next
  }
  snapshot(): SceneSnapshot {
    this.assertAlive()
    if (!this.active && this.cachedSnapshot) return this.cachedSnapshot
    this.diagnostics.snapshots++
    const snapshot = freeze({
      nodes: this.view().nodes,
      rootNodeIds: [...this.roots()],
      collections: Object.fromEntries(this.collections) as SceneSnapshot['collections'],
      materials: Object.fromEntries(this.materials) as SceneSnapshot['materials'],
      installedPlugins: [...this.plugins.installedPlugins],
      hasExplicitPluginInstallState: this.plugins.explicit,
      ...(this.retainedView().familyVersions
        ? { familyVersions: this.retainedView().familyVersions }
        : {}),
      ...(this.retainedView().quarantine ? { quarantine: this.retainedView().quarantine } : {}),
    })
    retainIntentIndexes(snapshot.nodes, this.indexes.intent)
    if (!this.active) this.cachedSnapshot = snapshot
    return snapshot
  }
  transact<T>(
    meta: CommitMeta,
    run: (tx: DocumentTx) => T,
  ): { result: T; commit: DocumentCommit | null } {
    return this.run(meta, run, true)
  }
  private run<T>(
    meta: CommitMeta,
    run: (tx: DocumentTx) => T,
    settle: boolean,
    kind: CommitKind = 'edit',
  ): { result: T; commit: DocumentCommit | null } {
    this.assertAlive()
    if (this.notifying) throw new Error('Cannot write during document notification')
    if (this.active) {
      try {
        const result = run(this.active.tx)
        this.assertSynchronous(result)
        return { result, commit: null }
      } catch (error) {
        this.active.failure = { error }
        throw error
      }
    }
    const previousView = this.retainedView()
    const state: Transaction = {
      nodes: new Map(),
      orders: new Map(),
      collections: new Map(),
      materials: new Map(),
      topology: new Set(),
      undo: [],
      writes: 0,
      tx: undefined!,
    }
    state.tx = this.makeTx(state)
    this.active = state
    const base = this.currentRevision
    const revision = freeze({ epoch: base.epoch, sequence: base.sequence + 1 })
    const id = randomId()
    state.settlement = { meta, id, base, revision, kind }
    let result: T
    let commit: DocumentCommit | null = null
    try {
      result = run(state.tx)
      this.assertSynchronous(result)
      this.throwIfFailed(state)
      const settlers = settle ? this.settlers : this.replaySettlers
      if (settlers.size) {
        let delta = state
        for (let round = 0; ; round++) {
          const pending = this.commitOf(delta, meta, id, base, revision, kind)
          if (!pending) break
          const checkpoint = {
            ...state,
            nodes: new Map(state.nodes),
            collections: new Map(state.collections),
            materials: new Map(state.materials),
            orders: new Map([...state.orders].map(([key, writes]) => [key, new Map(writes)])),
          }
          const writes = state.writes
          for (const settler of [...settlers]) {
            this.assertSynchronous(settler(pending, state.tx))
            this.throwIfFailed(state)
          }
          if (state.writes === writes) break
          if (round >= 31) throw new Error('Document settlers did not converge')
          delta = this.roundDelta(state, checkpoint)
        }
      }
      commit = this.commitOf(state, meta, id, base, revision, kind)
      this.validate(state)
      this.indexes.flushLevels()
      if (!commit) {
        for (const undo of [...state.undo].reverse()) undo()
        this.indexes.flushLevels()
      }
    } catch (error) {
      commit = null
      for (const undo of state.undo.reverse()) undo()
      this.indexes.flushLevels()
      throw error
    } finally {
      this.active = undefined
      // Empty/failed writes must not turn a staged read into a new committed boundary.
      if (!commit) {
        this.cachedView = previousView
        this.viewedState = undefined
        this.viewedWrites = -1
        this.viewedRevision = base
      }
      for (const id of state.topology) if (!this.orders.get(id)?.size) this.orders.delete(id)
    }
    if (commit) {
      // Capture the final staged view while its write set is available.
      this.active = state
      this.retainedView()
      this.active = undefined
      this.currentRevision = revision
      this.viewedState = undefined
      this.viewedWrites = -1
      this.viewedRevision = revision
      this.cachedSnapshot = undefined
      const before = this.lazyHistorySnapshot(this.historyView)
      for (const id of commit.changedIds)
        this.historyView = this.historyView.set(`nodes:${id}`, this.get(id))
      for (const [id, write] of state.collections)
        this.historyView = this.historyView.set(`collections:${id}`, write.after)
      for (const [id, write] of state.materials)
        this.historyView = this.historyView.set(`materials:${id}`, write.after)
      if (state.orders.has(null)) {
        const root = this.orders.get(null)?.root
        this.historyView = this.historyView.set('scene:rootNodeIds', () => orderArray(root))
      }
      if (state.plugins) {
        this.historyView = this.historyView.set(
          'scene:installedPlugins',
          this.plugins.installedPlugins,
        )
        this.historyView = this.historyView.set(
          'scene:hasExplicitPluginInstallState',
          this.plugins.explicit,
        )
      }
      this.history.record(
        this.authoredHistory(commit, state),
        before,
        this.lazyHistorySnapshot(this.historyView),
      )
      this.emit(commit, state)
    }
    return { result, commit }
  }
  private lazyHistorySnapshot(view: HistoryView): () => SceneSnapshot {
    let snapshot: SceneSnapshot | undefined
    return () => {
      if (!snapshot) {
        this.diagnostics.snapshots++
        snapshot = freeze(view.materialize())
      }
      return snapshot
    }
  }
  /** Settle staged writes when a following operation in the same transaction needs derived reads. */
  flushSettlers(): void {
    const state = this.active
    if (!state?.settlement || state.flushing) return
    const { meta, id, base, revision, kind } = state.settlement
    const settlers = kind === 'edit' ? this.settlers : this.replaySettlers
    state.flushing = true
    try {
      for (let round = 0; ; round++) {
        const pending = this.commitOf(state, meta, id, base, revision, kind)
        if (!pending) return
        const writes = state.writes
        for (const settle of settlers) {
          this.assertSynchronous(settle(pending, state.tx))
          this.throwIfFailed(state)
        }
        if (writes === state.writes) return
        if (round >= 31) throw new Error('Document settlers did not converge')
      }
    } finally {
      state.flushing = false
    }
  }
  private roundDelta(state: Transaction, checkpoint: Transaction): Transaction {
    const delta = {
      ...state,
      nodes: new Map(),
      collections: new Map(),
      materials: new Map(),
      orders: new Map(),
      plugins: undefined,
    } as Transaction
    for (const [id, write] of state.nodes)
      if (write !== checkpoint.nodes.get(id))
        delta.nodes.set(id, {
          before: checkpoint.nodes.has(id) ? checkpoint.nodes.get(id)!.after : write.before,
          after: write.after,
        })
    for (const [id, write] of state.collections)
      if (write !== checkpoint.collections.get(id))
        delta.collections.set(id, {
          before: checkpoint.collections.has(id)
            ? checkpoint.collections.get(id)!.after
            : write.before,
          after: write.after,
        })
    for (const [id, write] of state.materials)
      if (write !== checkpoint.materials.get(id))
        delta.materials.set(id, {
          before: checkpoint.materials.has(id) ? checkpoint.materials.get(id)!.after : write.before,
          after: write.after,
        })
    for (const [parent, writes] of state.orders)
      for (const [id, write] of writes) {
        const old = checkpoint.orders.get(parent)?.get(id)
        if (old === write) continue
        let changes = delta.orders.get(parent)
        if (!changes) {
          changes = new Map()
          delta.orders.set(parent, changes)
        }
        changes.set(id, { before: old ? old.after : write.before, after: write.after })
      }
    if (state.plugins !== checkpoint.plugins && state.plugins)
      delta.plugins = {
        before: checkpoint.plugins?.after ?? state.plugins.before,
        after: state.plugins.after,
      }
    return delta
  }
  private throwIfFailed(state: Transaction): void {
    if (state.failure) throw state.failure.error
  }
  private assertSynchronous(value: unknown): void {
    if (value && typeof (value as { then?: unknown }).then === 'function')
      throw new Error('Document transactions and settlers must be synchronous')
  }
  /** Replays exact writes; settlers have already contributed to the patch. */
  apply(patch: DocumentPatch, base: Revision, meta: CommitMeta): DocumentCommit | null {
    this.assertIdle()
    if (
      base.epoch !== this.currentRevision.epoch ||
      base.sequence !== this.currentRevision.sequence
    )
      throw new RevisionConflictError(base, this.currentRevision)
    return this.run(meta, () => this.writePatch(patch), false).commit
  }
  /** Load canonical data; all migrations belong at ingress. */
  load(snapshot: SceneSnapshot): DocumentCommit {
    const work = this.stageLoad(snapshot)
    let step = work.next()
    while (!step.done) step = work.next()
    return step.value()
  }
  /** Hydrate privately, yielding to the host between bounded tasks; publish one complete epoch. */
  async loadChunked(
    snapshot: SceneSnapshot,
    options: {
      budgetMs?: number
      yieldTask?: () => Promise<void>
      onChunk?: (milliseconds: number) => void
      signal?: AbortSignal
      epoch?: string
      expectedEpoch?: string
    } = {},
  ): Promise<DocumentCommit> {
    const budget = options.budgetMs ?? 8
    if (!(budget > 0 && Number.isFinite(budget))) throw new Error('Invalid load chunk budget')
    const base = this.currentRevision
    if (options.expectedEpoch !== undefined && base.epoch !== options.expectedEpoch)
      throw new RevisionConflictError({ epoch: options.expectedEpoch, sequence: 0 }, base)
    const work = this.stageLoad(snapshot, options.epoch)
    const yieldTask =
      options.yieldTask ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    for (;;) {
      options.signal?.throwIfAborted()
      if (base !== this.currentRevision) throw new RevisionConflictError(base, this.currentRevision)
      const start = performance.now()
      let step = work.next()
      while (!step.done && performance.now() - start < budget) step = work.next()
      if (!step.done) options.onChunk?.(performance.now() - start)
      if (step.done) {
        options.signal?.throwIfAborted()
        if (base !== this.currentRevision)
          throw new RevisionConflictError(base, this.currentRevision)
        const commit = step.value()
        options.onChunk?.(performance.now() - start)
        return commit
      }
      await yieldTask()
    }
  }
  private *stageLoad(
    snapshot: SceneSnapshot,
    epoch?: string,
  ): Generator<void, () => DocumentCommit> {
    this.assertIdle()
    if (!familyVersionsCurrent(snapshot.familyVersions ?? BASELINE_FAMILY_VERSIONS))
      throw new Error('SceneDocument requires current family versions; normalize at ingress')
    for (const section of ['nodes', 'collections', 'materials'] as const)
      if (
        !snapshot[section] ||
        typeof snapshot[section] !== 'object' ||
        Array.isArray(snapshot[section])
      )
        throw new Error(`Invalid snapshot ${section}`)
    if (!Array.isArray(snapshot.rootNodeIds) || !Array.isArray(snapshot.installedPlugins))
      throw new Error('Invalid snapshot order or plugins')
    let intentDrift = 0
    const migrated = this.options.replica
      ? snapshot
      : { ...snapshot, nodes: yield* resolveAllSteps(snapshot.nodes, () => intentDrift++) }
    const nodes = new Map<AnyNodeId, AnyNode>()
    const collections = new Map<CollectionId, Collection>()
    const materials = new Map<SceneMaterialId, SceneMaterial>()
    const orders = new Map<AnyNodeId | null, NodeOrder>()
    const indexes = new DocumentIndexes(nodes, (id) => orderArray(orders.get(id)?.root))
    const canonical: SceneSnapshot = {
      ...(migrated.familyVersions ? { familyVersions: { ...migrated.familyVersions } } : {}),
      ...(migrated.quarantine ? { quarantine: yield* copyLoadValue(migrated.quarantine) } : {}),
      nodes: {},
      collections: {},
      materials: {},
      rootNodeIds: [],
      installedPlugins: own(migrated.installedPlugins),
      hasExplicitPluginInstallState: migrated.hasExplicitPluginInstallState ?? false,
    }
    const patch = emptyPatch(),
      inverse = emptyPatch()
    const changed = new Set<AnyNodeId>()
    const kinds = new Set<string>()
    const buildOrder = function* (id: AnyNodeId | null, ids: readonly AnyNodeId[]) {
      const order = new NodeOrder()
      yield* order.hydrate(ids)
      if (order.size) orders.set(id, order)
    }
    for (const id in migrated.nodes) {
      const copied = yield* copyLoadValue(migrated.nodes[id as AnyNodeId]!)
      const previous = this.get(copied.id)
      const node = previous && equal(previous, copied) ? previous : copied
      if (isElementNode(node) && node.placements) {
        try {
          yield* preparePlacementTable(node.placements)
        } catch {
          // Loading preserves invalid stored fields for repair; edits still validate them.
        }
      }
      yield* buildOrder(node.id, childrenOf(node))
      const raw =
        'children' in node && Array.isArray(node.children)
          ? (Object.freeze({ ...node, children: Object.freeze([]) }) as unknown as AnyNode)
          : node
      nodes.set(node.id, raw)
      this.views.set(raw, { root: orders.get(node.id)?.root, node })
      canonical.nodes[node.id] = node
      indexes.node(undefined, node)
      if (node !== previous) {
        changed.add(node.id)
        kinds.add(node.type)
        if (previous) {
          kinds.add(previous.type)
          patch.nodeUpdates.push(nodeFields(previous, node))
          inverse.nodeUpdates.push(nodeFields(node, previous))
        } else {
          patch.nodeCreates.push({ node, position: -1 })
          inverse.nodeDeletes.push({ node, position: -1 })
        }
      }
      yield
    }
    for (const node of this.nodes.values()) {
      if (nodes.has(node.id)) continue
      changed.add(node.id)
      kinds.add(node.type)
      patch.nodeDeletes.push({ node: this.get(node.id)!, position: -1 })
      inverse.nodeCreates.push({ node: this.get(node.id)!, position: -1 })
      yield
    }
    for (const id in migrated.collections) {
      const collection = yield* copyLoadValue(migrated.collections[id as CollectionId]!)
      collections.set(collection.id, collection)
      canonical.collections[collection.id] = collection
      indexes.collectionChange(undefined, collection)
      yield
    }
    for (const id in migrated.materials) {
      const material = yield* copyLoadValue(migrated.materials[id as SceneMaterialId]!)
      materials.set(material.id as SceneMaterialId, material)
      canonical.materials[material.id as SceneMaterialId] = material
      yield
    }
    canonical.rootNodeIds = yield* copyLoadValue(migrated.rootNodeIds)
    yield* buildOrder(null, canonical.rootNodeIds)
    yield* indexes.hydrateLevels()
    // Load patches are replacement inputs; edits continue to emit anchored deltas.
    patch.rootNodeIds = canonical.rootNodeIds
    inverse.rootNodeIds = this.roots()
    patch.collectionChanges = [...collections].map(([id, collection]) => ({ id, collection }))
    for (const [id, collection] of this.collections) {
      inverse.collectionChanges ??= []
      inverse.collectionChanges.push({ id, collection })
      if (!collections.has(id)) patch.collectionChanges.push({ id, collection: null })
    }
    for (const id of collections.keys())
      if (!this.collections.has(id)) {
        inverse.collectionChanges ??= []
        inverse.collectionChanges.push({ id, collection: null })
      }
    patch.materialChanges = [...materials].map(([id, material]) => ({ id, material }))
    for (const [id, material] of this.materials) {
      inverse.materialChanges.push({ id, material })
      if (!materials.has(id)) patch.materialChanges.push({ id, material: null })
    }
    for (const id of materials.keys())
      if (!this.materials.has(id)) inverse.materialChanges.push({ id, material: null })
    const plugins = freeze({
      installedPlugins: canonical.installedPlugins,
      explicit: canonical.hasExplicitPluginInstallState!,
    })
    patch.pluginInstallState = plugins
    inverse.pluginInstallState = this.plugins
    // Freeze the envelopes incrementally; node values are already owned and frozen.
    for (const list of [
      patch.nodeCreates,
      patch.nodeDeletes,
      inverse.nodeCreates,
      inverse.nodeDeletes,
    ]) {
      for (const entry of list) {
        Object.freeze(entry)
        yield
      }
      Object.freeze(list)
    }
    Object.freeze(canonical.nodes)
    yield
    Object.freeze(canonical.collections)
    Object.freeze(canonical.materials)
    Object.freeze(canonical)
    yield
    const changedIds = readonlySet(changed)
    yield
    freeze(patch)
    yield
    freeze(inverse)
    yield
    const commit: DocumentCommit = Object.freeze({
      origin: 'load',
      history: 'ignore',
      kind: 'load',
      id: randomId(),
      base: this.currentRevision,
      revision: freeze({
        epoch: epoch ?? randomId(),
        sequence: epoch === this.currentRevision.epoch ? this.currentRevision.sequence + 1 : 0,
      }),
      patch,
      inverse,
      changedIds,
    })
    const historyView = HistoryView.fromSnapshot(
      canonical,
      () => this.diagnostics.nodeEnumerations++,
    )
    return () => {
      this.assertIdle()
      this.nodes = nodes
      this.collections = collections
      this.materials = materials
      this.orders = orders
      this.indexes = indexes
      this.diagnostics.intentDrift += intentDrift
      if (intentDrift) console.info('[scene load] Recomputed intent caches', { count: intentDrift })
      this.plugins = plugins
      this.historyView = historyView
      this.currentRevision = commit.revision
      this.cachedSnapshot = undefined
      this.cachedView = undefined
      this.viewedRevision = undefined
      this.history.clear()
      this.notifying = true
      const notify = (run: () => void) => {
        try {
          run()
        } catch (error) {
          console.error('Document listener failed', error)
        }
      }
      try {
        this.transient.clearAll()
        for (const listener of [...this.listeners]) notify(() => listener(commit))
        for (const [id, listeners] of [...this.nodeListeners])
          if (changed.has(id))
            for (const listener of [...listeners]) notify(() => listener(this.get(id)))
        for (const [kind, listeners] of [...this.kindListeners])
          if (kinds.has(kind)) for (const listener of [...listeners]) notify(() => listener(commit))
      } finally {
        this.notifying = false
      }
      // Replay settlers derive state from loaded content (e.g. a legacy install list); they
      // settle the published load in a follow-up commit that records no history.
      if (this.replaySettlers.size)
        this.run(
          { origin: 'load', history: 'ignore' },
          (tx) => {
            for (const settle of [...this.replaySettlers])
              this.assertSynchronous(settle(commit, tx))
          },
          false,
          'load',
        )
      return commit
    }
  }
  registerSettler(
    settle: (commit: DocumentCommit, tx: DocumentTx) => void,
    options?: { replay?: boolean },
  ): () => void {
    this.assertAlive()
    this.settlers.add(settle)
    if (options?.replay) this.replaySettlers.add(settle)
    return () => {
      this.settlers.delete(settle)
      this.replaySettlers.delete(settle)
    }
  }
  subscribe(listener: (commit: DocumentCommit) => void): () => void {
    this.assertAlive()
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  subscribeNode(id: AnyNodeId, listener: (node: AnyNode | undefined) => void): () => void {
    this.assertAlive()
    add(this.nodeListeners, id, listener)
    return () => remove(this.nodeListeners, id, listener)
  }
  subscribeKind(type: string, listener: (commit: DocumentCommit) => void): () => void {
    this.assertAlive()
    add(this.kindListeners, type, listener)
    return () => remove(this.kindListeners, type, listener)
  }
  private emit(commit: DocumentCommit, state: Transaction): void {
    const notify = (run: () => void) => {
      try {
        run()
      } catch (error) {
        console.error('Document listener failed', error)
      }
    }
    this.notifying = true
    try {
      for (const listener of [...this.listeners]) notify(() => listener(commit))
      const kinds = new Set<string>()
      for (const id of commit.changedIds) {
        const write = state.nodes.get(id) ?? {
          before: this.nodes.get(id),
          after: this.nodes.get(id),
        }
        if (write.before) kinds.add(write.before.type)
        if (write.after) kinds.add(write.after.type)
        for (const listener of [...(this.nodeListeners.get(id) ?? [])])
          notify(() => listener(this.get(id)))
      }
      for (const kind of kinds)
        for (const listener of [...(this.kindListeners.get(kind) ?? [])])
          notify(() => listener(commit))
    } finally {
      this.notifying = false
    }
  }
  dispose(): void {
    this.assertIdle()
    this.history.dispose()
    this.transient.dispose()
    this.listeners.clear()
    this.nodeListeners.clear()
    this.kindListeners.clear()
    this.settlers.clear()
    this.disposed = true
  }

  private writeNode(id: AnyNodeId, next: AnyNode | undefined): void {
    const state = this.active!
    const previous = this.nodes.get(id)
    if (next && 'children' in next && Array.isArray(next.children)) {
      const children = childrenOf(next)
      if (children.length) this.replaceOrder(id, children)
      next = Object.freeze({ ...next, children: Object.freeze([]) }) as unknown as AnyNode
    }
    if (!next && previous) this.replaceOrder(id, [])
    next = freeze(shareEqual(previous, next))
    if (equal(previous, next)) return
    const set = (value: AnyNode | undefined) => {
      const before = this.nodes.get(id)
      if (value) this.nodes.set(id, value)
      else this.nodes.delete(id)
      this.indexes.node(before, value)
    }
    state.undo.push(() => set(previous))
    set(next)
    state.writes++
    this.diagnostics.nodeWrites++
    const before = state.nodes.has(id) ? state.nodes.get(id)!.before : previous
    const write: NodeWrite = { before, after: next }
    state.nodes.set(id, write)
    if (!previous || !next || previous.parentId !== next.parentId) {
      state.topology.add(id)
      for (const node of [previous, next])
        if (node?.parentId) state.topology.add(node.parentId as AnyNodeId)
    }
  }
  private writeCollection(id: CollectionId, next: Collection | undefined): void {
    const state = this.active!
    const previous = this.collections.get(id)
    if (equal(previous, next)) return
    const set = (value: Collection | undefined) => {
      this.indexes.collectionChange(this.collections.get(id), value)
      if (value) this.collections.set(id, value)
      else this.collections.delete(id)
    }
    state.undo.push(() => set(previous))
    set(next)
    state.writes++
    state.collections.set(id, {
      before: state.collections.has(id) ? state.collections.get(id)!.before : previous,
      after: next,
    })
  }
  private writeMaterial(id: SceneMaterialId, next: SceneMaterial | undefined): void {
    const state = this.active!
    const previous = this.materials.get(id)
    if (equal(previous, next)) return
    state.undo.push(() => {
      if (previous) this.materials.set(id, previous)
      else this.materials.delete(id)
    })
    if (next) this.materials.set(id, next)
    else this.materials.delete(id)
    state.writes++
    state.materials.set(id, {
      before: state.materials.has(id) ? state.materials.get(id)!.before : previous,
      after: next,
    })
  }
  private order(parentId: AnyNodeId | null): NodeOrder {
    let order = this.orders.get(parentId)
    if (!order) {
      order = new NodeOrder()
      this.orders.set(parentId, order)
    }
    return order
  }
  private writeOrder(
    parentId: AnyNodeId | null,
    id: AnyNodeId,
    position: OrderPosition | null,
  ): void {
    const order = this.order(parentId),
      before = order.position(id)
    if (equal(before, position)) return
    const state = this.active!
    state.undo.push(position ? order.insert(id, position) : order.remove(id))
    let writes = state.orders.get(parentId)
    if (!writes) {
      writes = new Map()
      state.orders.set(parentId, writes)
    }
    writes.set(id, {
      before: writes.has(id) ? writes.get(id)!.before : before,
      after: order.position(id),
    })
    state.writes++
    this.diagnostics.orderWrites++
    if (parentId) state.topology.add(parentId)
    state.topology.add(id)
  }
  private replaceOrder(parentId: AnyNodeId | null, ids: readonly AnyNodeId[]): void {
    if (!ids.length && !this.orders.get(parentId)?.size) return
    if (new Set(ids).size !== ids.length)
      throw new Error('Inconsistent child/root order: duplicate id')
    const order = this.order(parentId),
      wanted = new Set(ids)
    for (const id of orderArray(order.root))
      if (!wanted.has(id)) this.writeOrder(parentId, id, null)
    let previous: AnyNodeId | null = null
    for (const id of ids) {
      const current = order.position(id)
      if (!current || current.previous !== previous)
        this.writeOrder(parentId, id, {
          previous,
          next: previous === null ? (order.at(0) ?? null) : null,
        })
      previous = id
    }
  }
  private writeRoots(ids: readonly AnyNodeId[]): void {
    this.replaceOrder(null, ids)
  }
  private writePlugins(next: PluginState): void {
    if (equal(this.plugins, next)) return
    const state = this.active!
    const previous = this.plugins
    state.undo.push(() => {
      this.plugins = previous
    })
    this.plugins = own(next)
    state.writes++
    state.plugins = { before: state.plugins?.before ?? previous, after: this.plugins }
  }
  private commitOf(
    state: Transaction,
    meta: CommitMeta,
    id: string,
    base: Revision,
    revision: Revision,
    kind: CommitKind,
  ): DocumentCommit | null {
    const patch = emptyPatch(),
      inverse = emptyPatch()
    const changedIds = new Set<AnyNodeId>()
    for (const [nodeId, write] of state.nodes) {
      const { before, after } = write
      if (equal(before, after)) continue
      changedIds.add(nodeId)
      if (!before && after) {
        patch.nodeCreates.push({ node: after, position: -1 })
        inverse.nodeDeletes.push({ node: after, position: -1 })
      } else if (before && !after) {
        patch.nodeDeletes.push({ node: before, position: -1 })
        inverse.nodeCreates.push({ node: before, position: -1 })
      } else if (before && after) {
        write.forward ??= nodeFields(before, after)
        write.inverse ??= nodeFields(after, before)
        patch.nodeUpdates.push(write.forward)
        inverse.nodeUpdates.push(write.inverse)
      }
    }
    for (const [collectionId, { before, after }] of state.collections) {
      if (equal(before, after)) continue
      patch.collectionChanges ??= []
      inverse.collectionChanges ??= []
      patch.collectionChanges.push({ id: collectionId, collection: after ?? null })
      inverse.collectionChanges.push({ id: collectionId, collection: before ?? null })
    }
    for (const [materialId, { before, after }] of state.materials) {
      if (equal(before, after)) continue
      patch.materialChanges.push({ id: materialId, material: after ?? null })
      inverse.materialChanges.push({ id: materialId, material: before ?? null })
    }
    const changes: NonNullable<DocumentPatch['orderChanges']>[number][] = [],
      reverse: typeof changes = []
    for (const [parentId, writes] of state.orders)
      for (const [nodeId, { before, after }] of writes) {
        if (equal(before, after)) continue
        changes.push({ parentId, id: nodeId, position: after })
        reverse.push({ parentId, id: nodeId, position: before })
        if (parentId) changedIds.add(parentId)
      }
    if (changes.length) {
      patch.orderChanges = changes
      inverse.orderChanges = reverse.reverse()
    }
    if (state.plugins && !equal(state.plugins.before, state.plugins.after)) {
      patch.pluginInstallState = state.plugins.after
      inverse.pluginInstallState = state.plugins.before
    }
    if (
      !changedIds.size &&
      !patch.collectionChanges?.length &&
      !patch.materialChanges.length &&
      !patch.orderChanges?.length &&
      !patch.pluginInstallState
    )
      return null
    return freeze({
      ...meta,
      kind,
      id,
      base,
      revision,
      patch,
      inverse,
      changedIds: readonlySet(changedIds),
    })
  }
  private authoredHistory(commit: DocumentCommit, state: Transaction): DocumentCommit {
    const before = (id: string) =>
      state.nodes.has(id) ? state.nodes.get(id)!.before : this.get(id)
    const after = (id: string) => this.get(id)
    return {
      ...commit,
      patch: authoredHistoryPatch(commit.patch, before, after),
      inverse: authoredHistoryPatch(commit.inverse, after, before),
    }
  }
  private capturePatchAnnotations(patch: DocumentPatch): DocumentPatch {
    return freeze({
      ...patch,
      nodeCreates: patch.nodeCreates.map((create) => ({
        ...create,
        node: withSceneNodeBuildImages(create.node, this.nodes.get(create.node.id)),
      })),
      nodeUpdates: patch.nodeUpdates.map((update) => {
        if (!Object.hasOwn(update.data, 'source')) return update
        const live = this.nodes.get(update.id)
        const images = live && readSceneNodeField(withSceneNodeBuildImages(live), SCENE_IMAGE_FIELD)
        if (!images) return update
        const restored = withSceneNodeBuildImages(update.data, live)
        if (readSceneNodeField(restored, SCENE_IMAGE_FIELD) !== images) return update
        return {
          ...update,
          data: { ...update.data, [SCENE_IMAGE_FIELD]: images } as SceneNodePatch['data'],
          removeFields: update.removeFields.filter((field) => field !== SCENE_IMAGE_FIELD),
        }
      }),
    })
  }
  private writePatch(patch: DocumentPatch, tolerant = false, expected?: DocumentPatch): void {
    for (const { node } of patch.nodeDeletes) {
      if (tolerant && !this.nodes.has(node.id)) continue
      if (!this.nodes.has(node.id)) throw new Error(`Missing node: ${node.id}`)
      this.writeNode(node.id, undefined)
    }
    for (const { node } of patch.nodeCreates) {
      if (this.nodes.has(node.id)) throw new Error(`Duplicate node: ${node.id}`)
      this.writeNode(node.id, own(tolerant ? withSceneNodeBuildImages(node) : node))
    }
    for (const { id, data, removeFields, derived } of patch.nodeUpdates) {
      if (tolerant && !this.nodes.has(id)) continue
      const node = this.nodes.get(id) ?? this.requireNode(id)
      let ownedData = own(data) as Record<string, unknown>
      let removed = removeFields
      if (tolerant) {
        ownedData = { ...ownedData }
        const candidate = { ...node, ...data } as Record<string, unknown>
        for (const field of removeFields) delete candidate[field]
        const masks = derivedParts(candidate, (id) => this.get(id))
        for (const field of Object.keys(ownedData))
          ownedData[field] = mergeAuthoredParts(
            field,
            (node as unknown as Record<string, unknown>)[field],
            ownedData[field],
            [...new Set([...(masks[field] ?? []), ...(derived?.[field] ?? [])])],
          )
      }
      if (
        tolerant &&
        [...Object.keys(data), ...removeFields].some((field) => field.startsWith('placements.'))
      ) {
        const table = isElementNode(node) ? node.placements : undefined
        const previous = expected?.nodeUpdates.find((update) => update.id === id)?.data as
          | Record<string, unknown>
          | undefined
        const expectedLength = previous?.['placements.rows.length']
        const fits =
          table &&
          (expectedLength === undefined || expectedLength === table.rows.length) &&
          Object.entries(data).every(([field, value]) => {
            if (!/^placements\.rows\.\d+$/.test(field)) return true
            const index = Number(field.slice(16))
            const current = table.rows[index]
            const expectedRow = previous?.[field] as { placementId: string } | undefined
            if (expectedRow) return current?.placementId === expectedRow.placementId
            if (current)
              return current.placementId === (value as { placementId: string }).placementId
            return expectedLength !== undefined && index >= table.rows.length
          })
        if (!fits) {
          ownedData = Object.fromEntries(
            Object.entries(ownedData).filter(([field]) => !field.startsWith('placements.')),
          )
          removed = removeFields.filter((field) => !field.startsWith('placements.'))
        }
      }
      if (Object.hasOwn(ownedData, 'children'))
        this.replaceOrder(id, ownedData.children as AnyNodeId[])
      const next = updateFields(node, ownedData, removed)
      if (next.id !== id) throw new Error('A node id cannot change')
      this.writeNode(id, freeze(tolerant ? withSceneNodeBuildImages(next, node) : next))
    }
    for (const { parentId, id, position } of patch.orderChanges ?? []) {
      if (tolerant && position && (!this.nodes.has(id) || (parentId && !this.nodes.has(parentId))))
        continue
      this.writeOrder(parentId, id, position)
    }
    for (const { id, children } of patch.childOrders ?? []) {
      this.requireNode(id)
      this.replaceOrder(id, children)
    }
    if (patch.rootNodeIds) this.writeRoots(patch.rootNodeIds)
    for (const { id, collection } of patch.collectionChanges ?? []) {
      if (collection && collection.id !== id) throw new Error('Collection id mismatch')
      this.writeCollection(id, collection ? own(collection) : undefined)
    }
    for (const { id, material } of patch.materialChanges) {
      if (material && material.id !== id) throw new Error('Material id mismatch')
      this.writeMaterial(id, material ? own(material) : undefined)
    }
    if (patch.pluginInstallState) this.writePlugins(patch.pluginInstallState)
    else if (patch.pluginChanges?.length) {
      const installed = new Set(this.plugins.installedPlugins)
      for (const { id, installed: enabled } of patch.pluginChanges) {
        if (enabled) installed.add(id)
        else installed.delete(id)
      }
      this.writePlugins({ installedPlugins: [...installed], explicit: true })
    }
  }
  private requireNode(id: AnyNodeId): AnyNode {
    const node = this.get(id)
    if (!node) throw new Error(`Missing node: ${id}`)
    return node
  }
  private validateElements(state: Transaction): void {
    if (!(this.indexes.elementCount || this.indexes.kind.get('element-type')?.size)) {
      let hadElements = false
      for (const { before } of state.nodes.values()) {
        if (isElementNode(before) || before?.type === 'element-type') {
          hadElements = true
          break
        }
      }
      if (!hadElements) return
    }
    this.diagnostics.elementValidationPasses++
    const affected = new Set(state.nodes.keys())
    for (const parentId of [...state.topology, ...state.orders.keys()])
      if (parentId && this.nodes.get(parentId)?.type === 'element-type') affected.add(parentId)
    const descendants = [...state.nodes]
      .filter(
        ([, { before, after }]) =>
          !before || !after || before.parentId !== after.parentId || before.type !== after.type,
      )
      .map(([id]) => id)
    const visited = new Set<AnyNodeId>()
    for (let i = 0; i < descendants.length; i++) {
      const id = descendants[i]!
      if (visited.has(id)) continue
      visited.add(id)
      if (isElementNode(this.nodes.get(id))) affected.add(id)
      descendants.push(...(this.indexes.parent.get(id) ?? []))
    }
    validateAffectedElementRelations(
      affected,
      (id) => {
        const node = this.nodes.get(id)
        return isElementNode(node) || node?.type === 'element-type' ? this.get(id) : node
      },
      (id) => {
        const node = this.nodes.get(id)
        const write = state.nodes.get(id)
        if (
          node &&
          ['site', 'building', 'level'].includes(node.type) &&
          (!write ||
            (write.before?.type === write.after?.type &&
              write.before?.parentId === write.after?.parentId))
        )
          return []
        const dependents = new Set<AnyNodeId>()
        for (const index of [
          this.indexes.byType,
          this.indexes.byHost,
          this.indexes.byAssembly,
          this.indexes.bySupport,
          this.indexes.byContainer,
        ])
          for (const dependent of index.get(id) ?? []) dependents.add(dependent)
        return dependents
      },
    )
  }
  private intentReader(state?: Transaction): IntentReader {
    return {
      get: (id) => this.get(id),
      ids: () => this.nodes.keys(),
      byKind: (kind) => this.byKind(kind),
      followers: (key) => this.indexes.followers.get(key) ?? [],
      ...(state
        ? {
            previous: (id: string) =>
              state.nodes.has(id) ? state.nodes.get(id)!.before : this.get(id),
          }
        : {}),
    }
  }
  private settleBindings(tx: DocumentTx): boolean {
    if (!this.active?.nodes.size || !this.indexes.intent.bound.size) return false
    this.diagnostics.intentSettlements++
    const patches = settleIntent(this.intentReader(this.active), this.active.nodes.keys())
    for (const patch of patches) tx.updateNode(patch.id, patch.data, patch.removeFields)
    return patches.length > 0
  }
  /** Attach after a facade's writer so subsequent rounds dispatch resolved follower ids. */
  registerIntentSettler(refreshView?: () => void): void {
    this.stopIntentSettler?.()
    if (!this.options.replica)
      this.stopIntentSettler = this.registerSettler(
        (_commit, tx) => {
          if (this.settleBindings(tx)) refreshView?.()
        },
        { replay: true },
      )
  }
  private validate(state: Transaction): void {
    validatePortLinkChanges(
      state.nodes.keys(),
      (id) => this.get(id as AnyNodeId),
      (id) => (state.nodes.has(id) ? state.nodes.get(id)!.before : this.get(id as AnyNodeId)),
    )
    const reader = this.intentReader(state)
    for (const [id, { after }] of state.nodes) {
      if (after) validateBindings(reader, after, true)
      else
        for (const feature of datumFeatures(state.nodes.get(id)!.before!))
          if (this.indexes.followers.get(targetKey(id, feature))?.size)
            throw new Error('Deleted binding target still has followers')
    }
    this.validateElements(state)
    for (const [id, { before, after }] of state.nodes) {
      if (
        after &&
        (after.id !== id ||
          typeof after.type !== 'string' ||
          !(after.parentId === null || typeof after.parentId === 'string'))
      )
        throw new Error(`Invalid node identity or parent: ${id}`)
      if (!after && this.indexes.memberships.has(id))
        throw new Error(`Deleted node remains in a collection: ${id}`)
      if (!after && before && this.order(before.parentId as AnyNodeId | null).has(id))
        throw new Error(`Deleted node remains in child/root order: ${id}`)
    }
    // Validate changed relationships, not unrelated defects retained by load().
    for (const [parentId, writes] of state.orders) {
      for (const [id, { before, after }] of writes) {
        if (!!before === !!after) continue
        if (!!after !== !!this.indexes.parent.get(parentId)?.has(id))
          throw new Error(`Inconsistent child/root order: ${id}`)
      }
    }
    for (const id of state.topology) {
      const node = this.nodes.get(id)
      if (!node) {
        if (state.nodes.get(id)?.before && this.indexes.parent.has(id))
          throw new Error(`Deleted parent still has children: ${id}`)
        continue
      }
      this.diagnostics.validations++
      const write = state.nodes.get(id)
      if (!write || (write.before && write.before.parentId === node.parentId)) continue
      if (node.parentId) this.requireNode(node.parentId as AnyNodeId)
      const parentOrder = this.order(node.parentId as AnyNodeId | null)
      if (!parentOrder.has(id)) throw new Error(`Inconsistent child/root order: ${id}`)
      if (write.before && this.order(write.before.parentId as AnyNodeId | null).has(id))
        throw new Error(`Inconsistent child/root order: ${id}`)
      const path: AnyNodeId[] = []
      const seen = new Map<AnyNodeId, number>()
      let parentId: AnyNodeId | null = id
      while (parentId) {
        const start = seen.get(parentId)
        if (start !== undefined) {
          if (
            path.slice(start).some((ancestor) => {
              const change = state.nodes.get(ancestor)
              return change && (!change.before || change.before.parentId !== change.after?.parentId)
            })
          )
            throw new Error('Parent cycle')
          break
        }
        seen.set(parentId, path.length)
        path.push(parentId)
        parentId = this.nodes.get(parentId)?.parentId as AnyNodeId | null
      }
    }
    for (const { after } of state.collections.values())
      if (after) {
        if (new Set(after.nodeIds).size !== after.nodeIds.length)
          throw new Error('Duplicate collection membership')
        for (const id of after.nodeIds) this.requireNode(id)
      }
  }
  private attach(id: AnyNodeId, parentId: AnyNodeId | null, position?: number): void {
    if (parentId) {
      const parent = this.nodes.get(parentId) ?? this.requireNode(parentId)
      if (parent.type === 'element-type')
        throw new Error('Element types cannot contain spatial children')
      if (!Object.hasOwn(parent, 'children'))
        this.writeNode(parentId, Object.freeze({ ...parent, children: [] }) as AnyNode)
    }
    const order = this.order(parentId)
    if (position === undefined && order.has(id)) return
    const length = order.size - (order.has(id) ? 1 : 0),
      at = position ?? length
    if (!Number.isInteger(at) || at < 0 || at > length) throw new Error('Invalid sibling position')
    if (order.has(id)) this.writeOrder(parentId, id, null)
    this.writeOrder(parentId, id, {
      previous: order.at(at - 1) ?? null,
      next: order.at(at) ?? null,
    })
  }
  private detach(id: AnyNodeId, parentId: AnyNodeId | null): void {
    this.writeOrder(parentId, id, null)
  }
  private setCollection(collection: Collection | undefined, id: CollectionId): void {
    const before = this.collections.get(id)
    const oldMembers = new Set(before?.nodeIds ?? [])
    const newMembers = new Set(collection?.nodeIds ?? [])
    for (const nodeId of new Set([...oldMembers, ...newMembers])) {
      if (oldMembers.has(nodeId) === newMembers.has(nodeId)) continue
      const node = this.nodes.get(nodeId) ?? this.requireNode(nodeId)
      if (node.type === 'item' || 'collectionIds' in node) {
        const ids = (
          (node as unknown as { collectionIds?: CollectionId[] }).collectionIds ?? []
        ).filter((value) => value !== id)
        if (newMembers.has(nodeId)) ids.push(id)
        this.writeNode(nodeId, own({ ...node, collectionIds: ids } as AnyNode))
      }
    }
    this.writeCollection(id, collection ? own(collection) : undefined)
  }
  private makeTx(state: Transaction): DocumentTx {
    const guard =
      <Args extends unknown[], Result>(run: (...args: Args) => Result) =>
      (...args: Args): Result => {
        if (this.active !== state) throw new Error('Transaction is no longer active')
        this.throwIfFailed(state)
        try {
          return run(...args)
        } catch (error) {
          state.failure = { error }
          throw error
        }
      }
    const tx: DocumentTx = {
      get: guard((id) => this.get(id)),
      query: guard((where) => this.query(where)),
      byKind: guard((type) => this.byKind(type)),
      byParent: guard((id) => this.byParent(id)),
      byLevel: guard((id) => this.byLevel(id)),
      byHost: guard((id) => this.byHost(id)),
      byType: guard((id) => this.byType(id)),
      byAssembly: guard((id) => this.byAssembly(id)),
      byCollection: guard((id) => this.byCollection(id)),
      roots: guard(() => this.roots()),
      children: guard((id) => this.children(id)),
      getCollection: guard((id) => this.getCollection(id)),
      getMaterial: guard((id) => this.getMaterial(id)),
      installedPlugins: guard(() => this.installedPlugins()),
      createNode: guard((node, parentId, position) => {
        if (this.nodes.has(node.id)) throw new Error(`Duplicate node: ${node.id}`)
        const parent = parentId ?? (node.parentId as AnyNodeId | null) ?? null
        if (parent) this.requireNode(parent)
        this.writeNode(node.id, own({ ...node, parentId: parent } as AnyNode))
        this.attach(node.id, parent, position)
      }),
      createNodes: guard((ops) => {
        // Insert first, so a batch may refer to a parent declared later in that batch.
        for (const { node, parentId } of ops) {
          if (this.nodes.has(node.id)) throw new Error(`Duplicate node: ${node.id}`)
          this.writeNode(
            node.id,
            own({ ...node, parentId: parentId ?? node.parentId ?? null } as AnyNode),
          )
        }
        for (const { node, parentId, collectionIds } of ops) {
          this.attach(node.id, parentId ?? (node.parentId as AnyNodeId | null) ?? null)
          for (const id of collectionIds ?? []) tx.addToCollection(id, [node.id])
        }
      }),
      updateNode: guard((id, data, removeFields = []) => {
        const before = this.nodes.get(id) ?? this.requireNode(id)
        const ownedData = own(data) as Record<string, unknown>
        if (Object.hasOwn(ownedData, 'children'))
          this.replaceOrder(id, ownedData.children as AnyNodeId[])
        let next = updateFields(before, ownedData, removeFields)
        if (next.id !== id) throw new Error('A node id cannot change')
        if (next.parentId !== before.parentId) {
          tx.reparentNode(id, next.parentId as AnyNodeId | null)
          next = updateFields(this.nodes.get(id)!, ownedData, removeFields)
        }
        this.writeNode(id, freeze(next))
      }),
      updateNodes: guard((updates) => {
        for (const { id, data } of updates) tx.updateNode(id, data)
      }),
      deleteNode: guard((id) => {
        const node = this.get(id)
        if (!node) return
        // Descendants come from the parent index, including staged nodes.
        const pending = [id],
          ordered: AnyNodeId[] = [],
          seen = new Set<AnyNodeId>()
        while (pending.length) {
          const current = pending.pop()!
          if (seen.has(current)) continue
          seen.add(current)
          ordered.push(current)
          pending.push(...(this.indexes.parent.get(current) ?? []))
        }
        const memberships = new Map<CollectionId, AnyNodeId[]>()
        for (const current of ordered)
          for (const collectionId of this.indexes.memberships.get(current) ?? []) {
            const ids = memberships.get(collectionId) ?? []
            ids.push(current)
            memberships.set(collectionId, ids)
          }
        for (const [collectionId, ids] of memberships) tx.removeFromCollection(collectionId, ids)
        for (const current of ordered.reverse()) {
          const currentNode = this.nodes.get(current)!
          this.detach(current, currentNode.parentId as AnyNodeId | null)
          this.writeNode(current, undefined)
        }
        this.detach(id, node.parentId as AnyNodeId | null)
      }),
      deleteNodes: guard((ids) => {
        for (const id of ids) tx.deleteNode(id)
      }),
      applyNodeChanges: guard((changes) => {
        tx.createNodes(changes.create ?? [])
        tx.updateNodes(changes.update ?? [])
        tx.deleteNodes(changes.delete ?? [])
      }),
      reparentNode: guard((id, parentId, position) => {
        const node = this.nodes.get(id) ?? this.requireNode(id)
        let ancestor = parentId
        const seen = new Set([id])
        while (ancestor) {
          if (ancestor === id) throw new Error('Parent cycle')
          if (seen.has(ancestor)) break
          seen.add(ancestor)
          ancestor = this.nodes.get(ancestor)?.parentId as AnyNodeId | null
        }
        this.detach(id, node.parentId as AnyNodeId | null)
        this.writeNode(id, freeze({ ...node, parentId } as AnyNode))
        this.attach(id, parentId, position)
      }),
      reorderChildren: guard((id, children) => {
        this.requireNode(id)
        this.replaceOrder(id, children)
      }),
      reorderRoots: guard((ids) => this.writeRoots(ids)),
      createCollection: guard((name, nodeIds = []) => {
        const id: CollectionId = `collection_${randomId()}`
        this.setCollection({ id, name, nodeIds: [...new Set(nodeIds)] }, id)
        return id
      }),
      setCollection: guard((collection) => this.setCollection(collection, collection.id)),
      updateCollection: guard((id, data) => {
        const current = this.collections.get(id)
        if (!current) throw new Error(`Missing collection: ${id}`)
        this.setCollection({ ...current, ...data, id }, id)
      }),
      deleteCollection: guard((id) => this.setCollection(undefined, id)),
      addToCollection: guard((id, nodeIds) => {
        const collection = this.collections.get(id)
        if (!collection) throw new Error(`Missing collection: ${id}`)
        tx.updateCollection(id, { nodeIds: [...new Set([...collection.nodeIds, ...nodeIds])] })
      }),
      removeFromCollection: guard((id, nodeIds) => {
        const collection = this.collections.get(id)
        if (!collection) throw new Error(`Missing collection: ${id}`)
        const removed = new Set(nodeIds)
        tx.updateCollection(id, {
          nodeIds: collection.nodeIds.filter((nodeId) => !removed.has(nodeId)),
        })
      }),
      addSceneMaterial: guard((material) =>
        this.writeMaterial(material.id as SceneMaterialId, own(material)),
      ),
      updateSceneMaterial: guard((id, data) => {
        const material = this.materials.get(id)
        if (!material) throw new Error(`Missing material: ${id}`)
        this.writeMaterial(id, own({ ...material, ...data, id }))
      }),
      removeSceneMaterial: guard((id) => this.writeMaterial(id, undefined)),
      setInstalledPlugins: guard((ids, options) =>
        this.writePlugins({
          installedPlugins: [...new Set(ids)],
          explicit: options?.explicit ?? this.plugins.explicit,
        }),
      ),
    }
    return tx
  }
}
