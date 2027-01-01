import { type ConstructionProfile, constructionProfile } from '../ingress/construction'
import {
  BASELINE_FAMILY_VERSIONS,
  familyVersionFields,
  familyVersionsCurrent,
  type SceneVersionFields,
} from '../ingress/normalize-scene'
import { targetKey } from '../intent/bindings'
import { datumFeatures } from '../intent/datums'
import { derivedParts, mergeAuthoredParts } from '../intent/derived'
import { resolveAllSteps } from '../intent/graph'
import { authoredHistoryPatch } from '../intent/history'
import { retainIntentIndexes } from '../intent/level-index'
import {
  freezeBindings,
  type IntentFollowerPreview,
  type IntentReader,
  listIntentFollowers,
  previewIntentFollowers,
  previewIntentOverrides,
  validateBindings,
} from '../intent/resolver'
import { cutOpening, refuseCutOpening } from '../intent/roof-top'
import { settleIntent } from '../intent/settlement'
import { lostTopTarget, restoredTop, type TopFact, topPatch } from '../intent/top-fact'
import { preparePlacementTable } from '../lib/placement-table'
import { randomId } from '../lib/random-id'
import { validateTerrainBreakRelations } from '../lib/terrain-break-validation'
import { yieldTask as nextTask } from '../lib/yield-task'
import { editRules } from '../registry/edit-rules'
import { isDerivedSurface } from '../registry/surface-host'
import { validateAffectedElementRelations } from '../registry/validate-relations'
import type { NodePredicate } from '../runtime/dependencies'
import type { Collection, CollectionId } from '../schema/collections'
import type { ElementBaseKinds } from '../schema/element-base-kinds'
import { isElementIn } from '../schema/element-classes'
import type { Binding } from '../schema/intent'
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
import { settleSceneEdit } from './operation-graph'
import { NodeOrder, type OrderPosition, type OrderRoot, orderArray } from './order'
import { DocumentTransient } from './transient'
import { nativeBuildUpEdit } from './type-build-up'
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
  ownFields,
  ownSaved,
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
  staged?: HistoryView
  nodes: Map<AnyNodeId, NodeWrite>
  collections: Map<CollectionId, ValueWrite<Collection>>
  materials: Map<SceneMaterialId, ValueWrite<SceneMaterial>>
  orders: Map<
    AnyNodeId | null,
    Map<AnyNodeId, { before: OrderPosition | null; after: OrderPosition | null }>
  >
  originalOrders?: Map<AnyNodeId | null, OrderRoot>
  rebuiltOrders?: Set<AnyNodeId | null>
  versions?: { before: SceneVersionFields; after: SceneVersionFields }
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
  authored?: Map<string, Set<string>>
  settling?: boolean
  rollback?: Set<() => void>
  flushing?: boolean
  finish?: () => void
  restoring?: () => SceneSnapshot
}
const emptyPatch = (): DocumentPatch => ({
  nodeCreates: [],
  nodeDeletes: [],
  nodeUpdates: [],
  materialChanges: [],
})

/** Whether every hole of a surface says what cuts it. */
function holesPaired(node: AnyNode, data: object = {}) {
  const { holes, holeMetadata } = { ...node, ...data } as {
    holes?: unknown[]
    holeMetadata?: unknown[]
  }
  return !holeMetadata || holes?.length === holeMetadata.length
}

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
  private historyView: HistoryView
  private readonly construction: ConstructionProfile
  private active?: Transaction
  private disposed = false
  private notifying = false
  private partialLoad = false
  private publishingBatch = false
  get isPublishingBatch() {
    return this.publishingBatch
  }
  get isPartialLoad() {
    return this.partialLoad
  }

  private indexes: DocumentIndexes
  private readonly listeners = new Set<(commit: DocumentCommit) => void>()
  private readonly nodeListeners = new Map<AnyNodeId, Set<(node: AnyNode | undefined) => void>>()
  private readonly kindListeners = new Map<string, Set<(commit: DocumentCommit) => void>>()
  private readonly replaySettlers = new Set<(commit: DocumentCommit, tx: DocumentTx) => void>()
  private readonly settlers = new Set<(commit: DocumentCommit, tx: DocumentTx) => void>()
  private refreshView?: (repaired?: Iterable<string>) => void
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
    private readonly options: { replica?: boolean; elementBase?: ElementBaseKinds } = {},
  ) {
    this.construction = constructionProfile(options.elementBase)
    this.indexes = new DocumentIndexes(
      this.nodes,
      (id) => this.children(id),
      this.construction.kinds,
    )
    this.historyView = HistoryView.fromSnapshot(
      {
        ...familyVersionFields(this.construction.versions),
        nodes: {},
        rootNodeIds: [],
        collections: {},
        materials: {},
        installedPlugins: [],
      },
      () => this.diagnostics.nodeEnumerations++,
    )
    this.history = new DocumentHistory(
      (patches, kind, returning, destination, source) => {
        const captured: (DocumentPatch | null)[] = []
        this.run(
          { origin: 'local', history: 'ignore' },
          () => {
            this.active!.restoring = destination
            for (const [index, patch] of patches.entries()) {
              const reverse = this.capturePatchAnnotations(returning[index]!)
              const kept = new Map<AnyNodeId, TopFact>()
              const applied = this.writePatch(patch, true, returning[index], source, kept)
              if (applied === false) captured.push(null)
              else if (!kept.size) captured.push(reverse)
              else
                captured.push(
                  freeze({
                    ...reverse,
                    nodeUpdates: reverse.nodeUpdates.map((update) =>
                      kept.has(update.id) ? { ...update, top: kept.get(update.id) } : update,
                    ),
                  }),
                )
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
    this.transient = new DocumentTransient(
      () => this.assertAlive(),
      (id) => this.get(id as AnyNodeId),
    )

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
    // Empty orders already have the frozen empty list on the owned record.
    if (!root && (!('children' in raw) || raw.children?.length === 0)) return raw
    const cached = this.views.get(raw)
    if (cached && cached.root === root) return cached.node
    // Most edited objects have just one or two children. Use the cached
    // immutable list directly there. Large storey orders stay lazy.
    const node = Object.freeze(
      root && root.size <= 16
        ? { ...raw, children: orderArray(root) }
        : {
            ...raw,
            get children() {
              return orderArray(root)
            },
          },
    ) as AnyNode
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
  previewIntentOverrides(
    overrides: NonNullable<import('./types').Preview['overrides']>,
    baseFor?: Parameters<typeof previewIntentOverrides>[2],
  ) {
    return previewIntentOverrides(this.intentReader(), overrides, baseFor)
  }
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
      if (state.versions)
        view = view
          .set('scene:familyVersions', state.versions.after.familyVersions)
          .set('scene:quarantine', state.versions.after.quarantine)
      if (state.plugins) {
        view = view.set('scene:installedPlugins', this.plugins.installedPlugins)
        view = view.set('scene:hasExplicitPluginInstallState', this.plugins.explicit)
      }
    }
    if (state) state.staged = view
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
        // Reuse the lazy reader itself. Wrapping the previous view in a
        // getter here retained every intervening transaction and made a
        // root read proportional to the length of the editing session.
        Object.defineProperty(
          next,
          'rootNodeIds',
          Object.getOwnPropertyDescriptor(previous, 'rootNodeIds')!,
        )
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
    if (this.partialLoad) throw new Error('Scene is still loading')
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
    if (kind === 'edit' && meta.origin === 'local') state.authored = new Map()
    state.tx = this.makeTx(state)
    this.active = state
    const base = this.currentRevision
    const revision = freeze({ epoch: base.epoch, sequence: base.sequence + 1 })
    const id = randomId()
    state.settlement = { meta, id, base, revision, kind }
    let result: T
    let commit: DocumentCommit | null = null
    try {
      let finished = -1
      const finish = () => {
        if (this.options.replica || state.writes === finished) return
        if (meta.origin === 'load' || !this.construction.active) {
          if (this.settleBindings(state.tx)) this.refreshView?.()
          return
        }
        const writes = state.writes
        if (!state.nodes.size && !state.topology.size) return
        const changed = state.topology.size
          ? [...state.nodes.keys(), ...state.topology]
          : state.nodes.keys()
        const settled = settleSceneEdit(previousView.nodes, previousView.nodes, changed, {
          get: (id) => this.get(id),
          write: (id, fields) => state.tx.updateNode(id, fields as Partial<AnyNode>),
          byType: (id) => this.indexes.byType.get(id) ?? [],
          supported: (id) => this.indexes.bySupport.get(id) ?? [],
          intent: (ids) => {
            this.settleBindings(state.tx, ids, previousView.nodes)
            return state.nodes.keys()
          },
          validate: () => this.validateElements(state),
          replay: kind !== 'edit',
          restoring: state.restoring,
          received: meta.origin === 'host',
        })
        if (writes !== state.writes) this.refreshView?.(settled.repaired)
        finished = state.writes
      }
      state.finish = () => this.settling(finish)
      result = run(state.tx)
      state.settling = true
      this.assertSynchronous(result)
      this.throwIfFailed(state)
      // The store facade publishes the first settlement round. Include
      // projected relations and all their changed ids in that notification.
      // During replay, draft restoration must precede validation.
      if (settle && this.refreshView) finish()
      const settlers = settle ? this.settlers : this.replaySettlers
      // What this edit brings along is written once everything else about it has settled.
      const authored = !this.options.replica && meta.origin !== 'load' && meta.origin !== 'host'
      let rulesDue = authored && settle && kind === 'edit'
      const bringAlong = () => {
        if (!rulesDue) return
        rulesDue = false
        this.applyEditRules(state, previousView.nodes, meta.restores)
      }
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
          finish()
          if (state.writes === writes) bringAlong()
          if (state.writes === writes) break
          if (round >= 31) throw new Error('Document settlers did not converge')
          delta = this.roundDelta(state, checkpoint)
        }
      } else {
        finish()
        bringAlong()
        finish()
      }
      if (authored) {
        const before = [previousView.nodes]
        const now = this.retainedView().nodes
        // An undo or a redo may bring back what was cut in the scene it goes back to.
        if (state.restoring && cutOpening(before, now, state.nodes.keys()))
          before.push(state.restoring().nodes)
        refuseCutOpening(before, now, state.nodes.keys())
        validateTerrainBreakRelations(previousView.nodes, now, state.nodes.keys())
      }
      commit = this.commitOf(state, meta, id, base, revision, kind)
      // Replica load packets carry stored data under the same contract as the initial seed.
      if (!this.options.replica || meta.origin !== 'load') this.validate(state)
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
        this.refreshView?.()
        for (const rollback of state.rollback ?? []) {
          try {
            rollback()
          } catch (error) {
            console.error('Failed to restore a staged scene index', error)
          }
        }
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
      // For a field edit the final staged history is exactly the commit.
      // Topology changes can include unchanged ancestors in the staged view.
      if (state.staged && !state.topology.size && state.nodes.size === commit.changedIds.size)
        this.historyView = state.staged
      else {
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
        if (state.versions)
          this.historyView = this.historyView
            .set('scene:familyVersions', state.versions.after.familyVersions)
            .set('scene:quarantine', state.versions.after.quarantine)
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
      }
      this.history.record(
        this.authoredHistory(commit, state),
        before,
        this.lazyHistorySnapshot(this.historyView),
      )
      this.transient.invalidate(
        (id) => {
          if (!commit.changedIds.has(id as AnyNodeId)) return undefined
          const write = state.nodes.get(id as AnyNodeId)
          if (write?.after && !write.before) return 'create'
          if (write?.before && !write.after) return 'delete'
          return 'update'
        },
        (id) => {
          const { before, after } = (state.nodes.get(id as AnyNodeId) ?? {}) as {
            before?: Record<string, unknown>
            after?: Record<string, unknown>
          }
          return new Set(
            Object.keys({ ...before, ...after }).filter(
              (field) => !equal(before?.[field], after?.[field]),
            ),
          )
        },
      )
      this.emit(commit, state)
    }
    return { result, commit }
  }
  private applyEditRules(
    state: Transaction,
    before: Record<string, AnyNode>,
    restores?: boolean,
  ): void {
    const rules = editRules()
    if (!rules.length || !(state.nodes.size || state.topology.size)) return
    const { tx } = state
    const written = new Set<string>()
    for (const rule of rules) {
      const changes = rule.settle({
        before,
        after: this.retainedView().nodes,
        changed: new Set([...state.nodes.keys(), ...state.topology]),
        restores,
      })
      if (!changes) continue
      for (const { id } of changes.update ?? []) written.add(id)
      for (const { node, parentId } of changes.create ?? []) written.add(node.id).add(parentId)
      for (const { id, data } of changes.update ?? [])
        if (this.get(id as AnyNodeId))
          tx.updateNode(
            id as AnyNodeId,
            data as Partial<AnyNode>,
            Object.keys(data).filter((key) => data[key] === undefined),
          )
      tx.createNodes(
        (changes.create ?? []).map(({ node, parentId }) => ({
          node,
          parentId: parentId as AnyNodeId,
        })),
      )
      tx.deleteNodes((changes.remove ?? []) as AnyNodeId[])
    }
    if (written.size) this.refreshView?.(written)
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
  /** A staged subscriber can repair its private index if the transaction aborts. */
  onRollback(rollback: () => void): void {
    if (!this.active) return
    this.active.rollback ??= new Set()
    this.active.rollback.add(rollback)
  }
  /** Nested synchronous writers participate in the edit without claiming user input. */
  settling<T>(run: () => T): T {
    const state = this.active
    if (!state || state.settling) return run()
    state.settling = true
    try {
      return run()
    } finally {
      state.settling = false
    }
  }
  /** Reconciliation must read the projected relationships of the current edit. */
  flushRelations(): void {
    if (!this.active?.flushing) this.active?.finish?.()
  }
  get activeOrigin() {
    return this.active?.settlement?.meta.origin
  }
  /** A staged notification precedes binding resolution. End-of-edit
   * subscribers must wait for the final document notification. */
  get isFlushingSettlers(): boolean {
    return this.active?.flushing === true
  }

  /** Settle staged writes when a following operation in the same transaction needs derived reads. */
  flushSettlers(): void {
    const state = this.active
    if (!state?.settlement || state.flushing) return
    const { meta, id, base, revision, kind } = state.settlement
    const settlers = kind === 'edit' ? this.settlers : this.replaySettlers
    if (!settlers.size) return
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
      originalOrders: undefined,
      rebuiltOrders: undefined,
      nodes: new Map(),
      collections: new Map(),
      materials: new Map(),
      orders: new Map(),
      plugins: undefined,
      versions: undefined,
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
    if (state.versions && state.versions !== checkpoint.versions)
      delta.versions = {
        before: checkpoint.versions?.after ?? state.versions.before,
        after: state.versions.after,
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
      /** @internal Already resolved by the progressive loader, with stable source order. */
      batch?: { append: boolean; final: boolean; rank: Record<string, number> }
      check?: () => void
    } = {},
  ): Promise<DocumentCommit> {
    const budget = options.budgetMs ?? 8
    if (!(budget > 0 && Number.isFinite(budget))) throw new Error('Invalid load chunk budget')
    const base = this.currentRevision
    if (options.expectedEpoch !== undefined && base.epoch !== options.expectedEpoch)
      throw new RevisionConflictError({ epoch: options.expectedEpoch, sequence: 0 }, base)
    const work = this.stageLoad(snapshot, options.epoch, options.batch)
    const yieldTask = options.yieldTask ?? nextTask
    for (;;) {
      options.signal?.throwIfAborted()
      options.check?.()
      if (base !== this.currentRevision) throw new RevisionConflictError(base, this.currentRevision)
      const start = performance.now()
      let step = work.next()
      while (!step.done && performance.now() - start < budget) step = work.next()
      if (!step.done) options.onChunk?.(performance.now() - start)
      if (step.done) {
        options.signal?.throwIfAborted()
        if (base !== this.currentRevision)
          throw new RevisionConflictError(base, this.currentRevision)
        options.check?.()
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
    batch?: { append: boolean; final: boolean; rank: Record<string, number> },
  ): Generator<void, () => DocumentCommit> {
    const append = batch?.append
    if (append && (!this.partialLoad || epoch !== this.currentRevision.epoch))
      throw new Error('Scene load superseded')
    this.assertIdle()
    if (
      !familyVersionsCurrent(
        snapshot.familyVersions ?? BASELINE_FAMILY_VERSIONS,
        this.construction.versions,
      )
    )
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
    const migrated =
      batch || this.options.replica
        ? snapshot
        : { ...snapshot, nodes: yield* resolveAllSteps(snapshot.nodes, () => intentDrift++) }
    const nodes = new Map<AnyNodeId, AnyNode>()
    const collections = new Map<CollectionId, Collection>()
    const materials = new Map<SceneMaterialId, SceneMaterial>()
    const orders = new Map<AnyNodeId | null, NodeOrder>()
    const indexes = new DocumentIndexes(
      nodes,
      (id) => orderArray(orders.get(id)?.root),
      this.construction.kinds,
    )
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
      if (isElementIn(node, this.construction.kinds) && node.placements) {
        try {
          yield* preparePlacementTable(node.placements)
        } catch {
          // Loading preserves invalid stored fields for repair; edits still validate them.
        }
      }
      yield* buildOrder(node.id, childrenOf(node))
      const raw =
        'children' in node && Array.isArray(node.children) && node.children.length
          ? (Object.freeze({ ...node, children: Object.freeze([]) }) as unknown as AnyNode)
          : node
      nodes.set(node.id, raw)
      this.views.set(raw, { root: orders.get(node.id)?.root, node })
      canonical.nodes[node.id] = node
      if (!append) indexes.node(undefined, node)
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
    if (!append)
      for (const node of this.nodes.values()) {
        yield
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
    if (!append) yield* indexes.hydrateLevels()
    // Load patches are replacement inputs; edits continue to emit anchored deltas.
    patch.rootNodeIds = canonical.rootNodeIds
    inverse.rootNodeIds = this.roots()
    patch.collectionChanges = [...collections].map(([id, collection]) => ({ id, collection }))
    for (const [id, collection] of this.collections) {
      inverse.collectionChanges ??= []
      inverse.collectionChanges.push({ id, collection })
      if (!append && !collections.has(id)) patch.collectionChanges.push({ id, collection: null })
    }
    for (const id of collections.keys())
      if (!this.collections.has(id)) {
        inverse.collectionChanges ??= []
        inverse.collectionChanges.push({ id, collection: null })
      }
    patch.materialChanges = [...materials].map(([id, material]) => ({ id, material }))
    if (!append)
      for (const [id, material] of this.materials) {
        inverse.materialChanges.push({ id, material })
        if (!materials.has(id)) patch.materialChanges.push({ id, material: null })
      }
    for (const id of materials.keys())
      if (!this.materials.has(id)) inverse.materialChanges.push({ id, material: null })
    const plugins = append
      ? this.plugins
      : freeze({
          installedPlugins: canonical.installedPlugins,
          explicit: canonical.hasExplicitPluginInstallState!,
        })
    // An append retains the settled installs. Re-announcing them invalidates every
    // earlier build, including those on storeys untouched by this packet.
    if (!append) {
      patch.pluginInstallState = plugins
      inverse.pluginInstallState = this.plugins
    }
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
    let historyView: HistoryView
    if (append) {
      historyView = this.historyView
      for (const id of changed) {
        historyView = historyView.set(`nodes:${id}`, canonical.nodes[id], batch.rank[id])
        yield
      }
      for (const [id, collection] of collections)
        historyView = historyView.set(`collections:${id}`, collection)
      historyView = historyView.set('scene:rootNodeIds', canonical.rootNodeIds)
    } else
      historyView = yield* HistoryView.loadSteps(
        canonical,
        () => this.diagnostics.nodeEnumerations++,
        batch?.rank,
      )
    return () => {
      this.assertIdle()
      if (append) {
        // All cloning, order building and persistent query writes finished off the live path.
        // Only the bounded packet's memberships are installed during publication.
        for (const [id, raw] of nodes) {
          const previous = this.nodes.get(id)
          this.nodes.set(id, raw)
          const order = orders.get(id)
          if (order) this.orders.set(id, order)
          else this.orders.delete(id)
          this.indexes.node(previous, canonical.nodes[id])
        }
        const roots = orders.get(null)
        if (roots) this.orders.set(null, roots)
        else this.orders.delete(null)
        for (const [id, collection] of collections) {
          this.indexes.collectionChange(this.collections.get(id), collection)
          this.collections.set(id, collection)
        }
        this.indexes.flushLevels()
      } else {
        this.nodes = nodes
        this.collections = collections
        this.materials = materials
        this.orders = orders
        this.indexes = indexes
      }
      this.partialLoad = batch?.final === false
      this.diagnostics.intentDrift += intentDrift
      if (intentDrift) console.info('[scene load] Recomputed intent caches', { count: intentDrift })
      this.plugins = plugins
      this.historyView = historyView
      this.currentRevision = commit.revision
      this.cachedSnapshot = undefined
      this.cachedView = undefined
      this.viewedRevision = undefined
      if (!append) this.history.clear()
      this.publishingBatch = !!batch
      this.notifying = true
      const notify = (run: () => void) => {
        try {
          run()
        } catch (error) {
          console.error('Document listener failed', error)
        }
      }
      try {
        if (!append) this.transient.clearAll()
        for (const listener of [...this.listeners]) notify(() => listener(commit))
        for (const [id, listeners] of [...this.nodeListeners])
          if (changed.has(id))
            for (const listener of [...listeners]) notify(() => listener(this.get(id)))
        for (const [kind, listeners] of [...this.kindListeners])
          if (kinds.has(kind)) for (const listener of [...listeners]) notify(() => listener(commit))
      } finally {
        this.notifying = false
        this.publishingBatch = false
      }
      // Replay settlers derive state from loaded content (e.g. a legacy install list); they
      // settle the published load in a follow-up commit that records no history.
      // Let each closed packet enable its plugins before the loader marks that packet dirty.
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

  /** Independent fields on an existing record already describe both sides of
   * the history patch. Keep untouched owned subtrees, even for a large host. */
  private updateOwnedFields(
    node: AnyNode,
    data: Record<string, unknown>,
    removed: readonly string[],
  ) {
    const id = node.id
    if (removed.length) return false
    const prior = this.active!.nodes.get(id)
    // A settler may add an independent relationship after an authored
    // edit. Compose disjoint writes without mutating a published patch.
    if (
      prior &&
      (!prior.before || !prior.forward || !prior.inverse || prior.forward.removeFields.length)
    )
      return false
    const record = node as Record<string, unknown>
    const forward: Record<string, unknown> = {},
      inverse: Record<string, unknown> = {}
    const added: string[] = []
    let changed = false
    for (const key of Object.keys(data)) {
      if (
        (prior && Object.hasOwn(prior.forward!.data, key)) ||
        data[key] === undefined ||
        key === 'id' ||
        key === 'children' ||
        key === 'parentId' ||
        key === 'placements' ||
        key === 'source' ||
        key.includes('.') ||
        key === '__proto__'
      )
        return false
      const present = Object.hasOwn(record, key)
      const value = present ? shareEqual(record[key], data[key]) : data[key]
      if (present && Object.is(value, record[key])) continue
      changed = true
      forward[key] = freeze(value)
      if (present) inverse[key] = record[key]
      else added.push(key)
    }
    if (!changed) return true
    const next = Object.freeze({ ...node, ...forward }) as AnyNode
    this.writeNode(id, next, {
      before: prior?.before ?? node,
      after: next,
      forward: {
        id,
        data: (prior ? { ...prior.forward!.data, ...forward } : forward) as Partial<AnyNode>,
        removeFields: [],
      },
      inverse: {
        id,
        data: (prior ? { ...prior.inverse!.data, ...inverse } : inverse) as Partial<AnyNode>,
        removeFields: prior ? [...prior.inverse!.removeFields, ...added] : added,
      },
    })
    return true
  }
  private noteAuthored(id: string, field: string) {
    const state = this.active!
    if (!state.authored || state.settling || state.flushing) return
    let fields = state.authored.get(id)
    if (!fields) {
      fields = new Set()
      state.authored.set(id, fields)
    }
    fields.add(field)
  }
  private writeNode(id: AnyNodeId, next: AnyNode | undefined, fields?: NodeWrite): void {
    const state = this.active!
    const previous = this.nodes.get(id)
    if (next && 'children' in next && Array.isArray(next.children)) {
      const children = childrenOf(next)
      if (children.length) {
        this.replaceOrder(id, children)
        next = Object.freeze({ ...next, children: Object.freeze([]) }) as unknown as AnyNode
      }
    }
    if (!next && previous) this.replaceOrder(id, [])
    if (!fields) {
      next = freeze(shareEqual(previous, next))
      if (equal(previous, next)) return
    }
    if (state.authored && !state.settling && !state.flushing) {
      if (!previous || !next) this.noteAuthored(id, '$node')
      else {
        const delta =
          fields?.forward && !state.nodes.has(id) ? fields.forward : nodeFields(previous, next)
        for (const key of Object.keys(delta.data)) this.noteAuthored(id, key)
        for (const key of delta.removeFields) this.noteAuthored(id, key)
      }
    }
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
    const write: NodeWrite = fields ?? { before, after: next }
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
    if (!state.orders.has(parentId)) {
      state.originalOrders ??= new Map()
      state.originalOrders.set(parentId, order.root)
    } else if (state.orders.get(parentId)?.has(id)) {
      state.rebuiltOrders ??= new Set()
      state.rebuiltOrders.add(parentId)
    }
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
  private writeVersions(fields: SceneVersionFields) {
    const state = this.active!
    const { familyVersions, quarantine } = this.retainedView()
    const current = { familyVersions, quarantine }
    if (equal(current, fields)) return
    state.versions = { before: state.versions?.before ?? current, after: ownSaved(fields) }
    state.writes++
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
      if (!write.forward && equal(before, after)) continue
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
    for (const [parentId, writes] of state.orders) {
      // A rebuild can detach several children and insert the same ids in a
      // different order. Intermediate neighbours are no longer valid anchors.
      // Emit only touched slots, in destination order in each direction.
      if (
        writes.size > 1 &&
        state.rebuiltOrders?.has(parentId) &&
        state.originalOrders?.has(parentId)
      ) {
        const start = orderArray(state.originalOrders.get(parentId))
        const end = orderArray(this.orders.get(parentId)?.root)
        if (equal(start, end)) continue
        const moves = (ids: readonly AnyNodeId[]) => {
          const result: typeof changes = []
          const remaining = new Set(writes.keys())
          for (const [i, id] of ids.entries()) {
            if (!remaining.delete(id)) continue
            result.push({
              parentId,
              id,
              position: { previous: ids[i - 1] ?? null, next: i ? (ids[i + 1] ?? null) : null },
            })
          }
          for (const id of remaining) result.push({ parentId, id, position: null })
          return result
        }
        changes.push(...moves(end))
        reverse.push(...moves(start).reverse())
        if (parentId) changedIds.add(parentId)
        continue
      }
      for (const [nodeId, { before, after }] of writes) {
        if (equal(before, after)) continue
        changes.push({ parentId, id: nodeId, position: after })
        reverse.push({ parentId, id: nodeId, position: before })
        if (parentId) changedIds.add(parentId)
      }
    }
    if (changes.length) {
      patch.orderChanges = changes
      inverse.orderChanges = reverse.reverse()
    }
    if (state.versions && !equal(state.versions.before, state.versions.after)) {
      patch.versions = state.versions.after
      inverse.versions = state.versions.before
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
      !patch.versions &&
      !patch.pluginInstallState
    )
      return null
    if (state.authored) patch.authored = state.authored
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
  private writePatch(
    patch: DocumentPatch,
    tolerant = false,
    expected?: DocumentPatch,
    source?: () => SceneSnapshot,
    kept?: Map<AnyNodeId, TopFact>,
  ) {
    const get = (id: string) => this.nodes.get(id as AnyNodeId)
    const tops = new Map<AnyNodeId, TopFact>()
    if (tolerant) {
      const superseded = new Map<AnyNodeId, TopFact>()
      for (const { id, top } of patch.nodeUpdates) {
        const node = get(id)
        if (!node || !top) continue
        const left = expected?.nodeUpdates.find((update) => update.id === id)?.top
        const chosen = restoredTop(
          node,
          top,
          left,
          get,
          () => this.retainedView().nodes,
          () => source?.().nodes,
        )
        if (chosen !== top) {
          superseded.set(id, chosen)
          // The peer may have chosen exactly the destination of this step.
          if (equal(chosen, top)) kept?.set(id, chosen)
        }
        tops.set(id, chosen)
      }
      // If the entire edit is now a peer's choice, its derived writes (including
      // creates the peer may already have rebuilt) no longer belong to us either.
      const writes = expected?.authored ?? patch.authored
      if (
        superseded.size &&
        writes?.size &&
        !patch.collectionChanges?.length &&
        !patch.materialChanges.length &&
        !patch.pluginInstallState &&
        [...writes].every(([id, fields]) => {
          const fact = superseded.get(id as AnyNodeId)
          return fact && [...fields].every((field) => Object.hasOwn(fact, field))
        })
      )
        return false
    }
    for (const { node } of patch.nodeDeletes) {
      if (tolerant && !this.nodes.has(node.id)) continue
      if (!this.nodes.has(node.id)) throw new Error(`Missing node: ${node.id}`)
      this.writeNode(node.id, undefined)
    }
    for (const { node, top } of patch.nodeCreates) {
      // A prior replay may already have regenerated this surface from a peer's rooms.
      if (tolerant && isDerivedSurface(node) && isDerivedSurface(get(node.id))) continue
      if (this.nodes.has(node.id)) throw new Error(`Duplicate node: ${node.id}`)
      if (tolerant && top) tops.set(node.id, top)
      this.writeNode(node.id, ownSaved(tolerant ? withSceneNodeBuildImages(node) : node))
    }
    for (const { id, data, removeFields, derived } of patch.nodeUpdates) {
      if (tolerant && !this.nodes.has(id)) continue
      const node = this.nodes.get(id) ?? this.requireNode(id)
      let ownedData = ownFields(data)
      let removed = removeFields
      if (tolerant) {
        ownedData = { ...ownedData }
        // Where somebody opened or closed one since, a step that only moved the holes would bring
        // back one that nothing cuts: they stay as they are.
        if (holesPaired(node) && !holesPaired(node, ownedData)) {
          delete ownedData.holes
          delete ownedData.holeMetadata
        }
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
        const table = isElementIn(node, this.construction.kinds) ? node.placements : undefined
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
      if (this.updateOwnedFields(node, ownedData, removed)) continue
      if (Object.hasOwn(ownedData, 'children'))
        this.replaceOrder(id, ownedData.children as AnyNodeId[])
      const next = updateFields(node, ownedData, removed)
      if (next.id !== id) throw new Error('A node id cannot change')
      this.writeNode(id, freeze(tolerant ? withSceneNodeBuildImages(next, node) : next))
    }
    for (const { parentId, id, position } of patch.orderChanges ?? []) {
      // A peer or a later unrecorded settlement can reparent a sibling.
      // A historical position cannot transfer ownership back to this list.
      if (tolerant && Boolean(position) !== (this.nodes.get(id)?.parentId === parentId)) continue
      this.writeOrder(parentId, id, position)
    }
    // A projected draft patch carries full sibling lists. Children added
    // afterwards (including generated floor cuts) are outside that snapshot.
    const restoreOrder = (parentId: AnyNodeId | null, ids: readonly AnyNodeId[]) => {
      if (!tolerant) return this.replaceOrder(parentId, ids)
      const belongs = (id: AnyNodeId) => this.nodes.get(id)?.parentId === parentId
      const wanted = new Set(ids.filter(belongs))
      for (const id of orderArray(this.order(parentId).root)) if (belongs(id)) wanted.add(id)
      this.replaceOrder(parentId, [...wanted])
    }
    for (const { id, children } of patch.childOrders ?? []) {
      if (tolerant && !this.nodes.has(id)) continue
      this.requireNode(id)
      restoreOrder(id, children)
    }
    if (patch.rootNodeIds) restoreOrder(null, patch.rootNodeIds)
    // Restore child order first. A rebuilt roof has no underside until its segments are back.
    let surfaces: SceneSnapshot['nodes'] | undefined
    const current = () => (surfaces ??= this.retainedView().nodes)
    for (const [id, top] of tops) {
      const node = this.requireNode(id)
      const { data, removeFields } = topPatch(node, top)
      let next = updateFields(node, ownFields(data), removeFields)
      const link = top.top as Binding | undefined
      const frozen =
        link?.target &&
        lostTopTarget(next, link, get, current) &&
        freezeBindings(next, new Set([link.target]), get, this.active?.restoring?.().nodes)
      if (frozen) next = updateFields(next, ownFields(frozen.data), frozen.removeFields ?? [])
      if (!equal(next, node)) this.writeNode(id, freeze(next))
    }
    for (const { id, collection } of patch.collectionChanges ?? []) {
      if (collection && collection.id !== id) throw new Error('Collection id mismatch')
      this.writeCollection(id, collection ? ownSaved(collection) : undefined)
    }
    for (const { id, material } of patch.materialChanges) {
      if (material && material.id !== id) throw new Error('Material id mismatch')
      this.writeMaterial(id, material ? ownSaved(material) : undefined)
    }
    if (patch.versions) this.writeVersions(patch.versions)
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
        if (isElementIn(before, this.construction.kinds) || before?.type === 'element-type') {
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
      if (isElementIn(this.nodes.get(id), this.construction.kinds)) affected.add(id)
      descendants.push(...(this.indexes.parent.get(id) ?? []))
    }
    validateAffectedElementRelations(
      affected,
      (id) => this.get(id),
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
      this.construction,
      (id) => (state.nodes.has(id) ? state.nodes.get(id)!.before : this.get(id)),
      (id) => state.nodes.get(id)?.forward,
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
  private settleBindings(
    tx: DocumentTx,
    changed?: Set<string>,
    previous?: SceneSnapshot['nodes'],
  ): boolean {
    if (
      !this.active ||
      !(changed?.size ?? this.active.nodes.size) ||
      !this.indexes.intent.bound.size
    )
      return false
    this.diagnostics.intentSettlements++
    const reader = this.intentReader(this.active)
    // Order is stored separately. A reordered flight still changes its
    // assembly's vertical extent, even without an ordinary field write.
    const patches = settleIntent(
      previous ? { ...reader, previous: (id) => previous[id] } : reader,
      changed ?? this.active.nodes.keys(),
    )
    for (const patch of patches) tx.updateNode(patch.id, patch.data, patch.removeFields)
    return patches.length > 0
  }
  setViewRefresher(refreshView: (repaired?: Iterable<string>) => void): void {
    this.refreshView = refreshView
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
    if (
      this.options.replica ||
      state.settlement?.meta.origin === 'load' ||
      !this.construction.active
    )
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
        this.writeNode(nodeId, ownSaved({ ...node, collectionIds: ids } as AnyNode))
      }
    }
    this.writeCollection(id, collection ? ownSaved(collection) : undefined)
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
      elementBaseActive: this.construction.active,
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
        this.writeNode(node.id, ownSaved({ ...node, parentId: parent } as AnyNode))
        this.attach(node.id, parent, position)
      }),
      createNodes: guard((ops) => {
        // Insert first, so a batch may refer to a parent declared later in that batch.
        for (const { node, parentId } of ops) {
          if (this.nodes.has(node.id)) throw new Error(`Duplicate node: ${node.id}`)
          this.writeNode(
            node.id,
            ownSaved({ ...node, parentId: parentId ?? node.parentId ?? null } as AnyNode),
          )
        }
        for (const { node, parentId, collectionIds } of ops) {
          this.attach(node.id, parentId ?? (node.parentId as AnyNodeId | null) ?? null)
          for (const id of collectionIds ?? []) tx.addToCollection(id, [node.id])
        }
      }),
      updateNode: guard((id, data, removeFields = []) => {
        const before = this.nodes.get(id) ?? this.requireNode(id)
        const override =
          !state.settling && !state.flushing && state.settlement?.kind === 'edit'
            ? nativeBuildUpEdit(before, data as Record<string, unknown>, removeFields, (key) =>
                this.get(key),
              )
            : undefined
        const ownedData = ownFields(
          override ? ({ ...data, ...override } as Partial<AnyNode>) : data,
        )
        if (this.updateOwnedFields(before, ownedData, removeFields)) return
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
        this.writeMaterial(material.id as SceneMaterialId, ownSaved(material)),
      ),
      updateSceneMaterial: guard((id, data) => {
        const material = this.materials.get(id)
        if (!material) throw new Error(`Missing material: ${id}`)
        this.writeMaterial(id, ownSaved({ ...material, ...data, id }))
      }),
      removeSceneMaterial: guard((id) => this.writeMaterial(id, undefined)),
      setVersionFields: guard((fields) => this.writeVersions(fields)),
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
