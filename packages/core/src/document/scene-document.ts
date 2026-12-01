import type { NodePredicate } from '../runtime/dependencies'
import type { Collection, CollectionId } from '../schema/collections'
import type { SceneMaterial, SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import type { SceneNodePatch } from '../store/use-scene'
import { DocumentHistory } from './history'
import { add, DocumentIndexes, remove } from './indexes'
import { DocumentTransient } from './transient'
import type {
  CommitMeta,
  DocumentCommit,
  DocumentPatch,
  DocumentReader,
  DocumentTx,
  Revision,
  SceneDocumentOptions,
} from './types'
import { childrenOf, equal, freeze, nodeFields, own, readonlySet, updateFields } from './values'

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
  roots?: { before: readonly AnyNodeId[]; after: readonly AnyNodeId[] }
  plugins?: { before: PluginState; after: PluginState }
  topology: Set<AnyNodeId>
  undo: (() => void)[]
  writes: number
  failure?: { error: unknown }
  tx: DocumentTx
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
  private readonly nodes = new Map<AnyNodeId, AnyNode>()
  private readonly collections = new Map<CollectionId, Collection>()
  private readonly materials = new Map<SceneMaterialId, SceneMaterial>()
  private rootIds: readonly AnyNodeId[] = freeze([])
  private plugins: PluginState = freeze({ installedPlugins: [], explicit: false })
  private currentRevision: Revision = freeze({ epoch: crypto.randomUUID(), sequence: 0 })
  private cachedSnapshot?: SceneSnapshot
  private active?: Transaction
  private disposed = false
  private notifying = false
  private readonly indexes = new DocumentIndexes(this.nodes)
  private readonly listeners = new Set<(commit: DocumentCommit) => void>()
  private readonly nodeListeners = new Map<AnyNodeId, Set<(node: AnyNode | undefined) => void>>()
  private readonly kindListeners = new Map<string, Set<(commit: DocumentCommit) => void>>()
  private readonly settlers = new Set<(commit: DocumentCommit, tx: DocumentTx) => void>()
  readonly history: DocumentHistory
  readonly transient: DocumentTransient
  /** Work counters exclude caller-requested snapshots; useful for cost regression benches. */
  readonly diagnostics = { nodeWrites: 0, snapshots: 0 }

  constructor(
    snapshot?: SceneSnapshot,
    private readonly options: SceneDocumentOptions = {},
  ) {
    this.history = new DocumentHistory(
      (patches) => {
        this.run(
          { origin: 'local', history: 'ignore' },
          () => {
            for (const patch of patches) this.writePatch(patch)
          },
          false,
        )
      },
      () => this.assertIdle(),
    )
    this.transient = new DocumentTransient(() => this.assertAlive())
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
    return this.nodes.get(id)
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
    return this.rootIds
  }
  children(id: AnyNodeId): readonly AnyNodeId[] {
    return childrenOf(this.get(id))
  }
  private selected(ids: Iterable<AnyNodeId>): readonly AnyNode[] {
    return freeze(
      Array.from(ids, (id) => this.nodes.get(id)).filter((node): node is AnyNode => !!node),
    )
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
  byCollection(id: CollectionId): readonly AnyNode[] {
    return this.selected(this.indexes.collection.get(id) ?? [])
  }
  query(predicate: NodePredicate): readonly AnyNode[] {
    const { type, parentId } = predicate
    const candidates =
      parentId !== undefined
        ? this.byParent(parentId as AnyNodeId | null)
        : typeof type === 'string'
          ? this.byKind(type)
          : type
            ? this.selected(
                new Set(type.flatMap((kind) => [...(this.indexes.kind.get(kind) ?? [])])),
              )
            : this.nodes.values()
    return freeze(
      Array.from(candidates).filter(
        (node) =>
          type === undefined ||
          (typeof type === 'string' ? node.type === type : type.includes(node.type)),
      ),
    )
  }
  snapshot(): SceneSnapshot {
    this.assertAlive()
    if (!this.active && this.cachedSnapshot) return this.cachedSnapshot
    this.diagnostics.snapshots++
    const snapshot = freeze({
      nodes: Object.fromEntries(this.nodes) as SceneSnapshot['nodes'],
      rootNodeIds: [...this.rootIds],
      collections: Object.fromEntries(this.collections) as SceneSnapshot['collections'],
      materials: Object.fromEntries(this.materials) as SceneSnapshot['materials'],
      installedPlugins: [...this.plugins.installedPlugins],
      hasExplicitPluginInstallState: this.plugins.explicit,
    })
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
    loading = false,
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
    const state: Transaction = {
      nodes: new Map(),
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
    const revision = freeze(
      loading
        ? { epoch: crypto.randomUUID(), sequence: 0 }
        : { epoch: base.epoch, sequence: base.sequence + 1 },
    )
    const id = crypto.randomUUID()
    let result: T
    let commit: DocumentCommit | null
    try {
      result = run(state.tx)
      this.assertSynchronous(result)
      this.throwIfFailed(state)
      commit = this.commitOf(state, meta, id, base, revision)
      if (settle && commit) {
        for (let round = 0; ; round++) {
          const writes = state.writes
          for (const settler of [...this.settlers]) {
            const pending = this.commitOf(state, meta, id, base, revision)
            if (pending) this.assertSynchronous(settler(pending, state.tx))
          }
          this.throwIfFailed(state)
          if (state.writes === writes) break
          if (round >= 31) throw new Error('Document settlers did not converge')
        }
        commit = this.commitOf(state, meta, id, base, revision)
      }
      this.validate(state)
      this.indexes.flushLevels()
      if (!commit && !loading) {
        for (const undo of [...state.undo].reverse()) undo()
        this.indexes.flushLevels()
      }
      if (loading && !commit)
        commit = freeze({
          ...meta,
          id,
          base,
          revision,
          patch: emptyPatch(),
          inverse: emptyPatch(),
          changedIds: readonlySet<AnyNodeId>([]),
        })
    } catch (error) {
      for (const undo of state.undo.reverse()) undo()
      this.indexes.flushLevels()
      throw error
    } finally {
      this.active = undefined
    }
    if (commit) {
      this.currentRevision = revision
      this.cachedSnapshot = undefined
      if (loading) this.history.clear()
      else this.history.record(commit)
      this.emit(commit, state)
    }
    return { result, commit }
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
  /** Canonical snapshots need no migration; legacy loaders supply explicit migration functions. */
  load(snapshot: SceneSnapshot): DocumentCommit {
    this.assertIdle()
    let migrated = structuredClone(snapshot)
    for (const migrate of this.options.migrations ?? []) migrated = migrate(migrated)
    return this.run(
      { origin: 'load', history: 'ignore' },
      () => {
        for (const id of this.nodes.keys())
          if (!Object.hasOwn(migrated.nodes, id)) this.writeNode(id, undefined)
        for (const node of Object.values(migrated.nodes)) this.writeNode(node.id, own(node))
        for (const id of this.collections.keys())
          if (!Object.hasOwn(migrated.collections, id)) this.writeCollection(id, undefined)
        for (const collection of Object.values(migrated.collections))
          this.writeCollection(collection.id, own(collection))
        for (const id of this.materials.keys())
          if (!Object.hasOwn(migrated.materials, id)) this.writeMaterial(id, undefined)
        for (const material of Object.values(migrated.materials))
          this.writeMaterial(material.id as SceneMaterialId, own(material))
        this.writeRoots(migrated.rootNodeIds)
        this.writePlugins({
          installedPlugins: [...migrated.installedPlugins],
          explicit: migrated.hasExplicitPluginInstallState ?? false,
        })
      },
      false,
      true,
    ).commit!
  }
  registerSettler(settle: (commit: DocumentCommit, tx: DocumentTx) => void): () => void {
    this.assertAlive()
    this.settlers.add(settle)
    return () => {
      this.settlers.delete(settle)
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
        const write = state.nodes.get(id)!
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
    this.history.clear()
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
    if (before && next) {
      write.forward = nodeFields(before, next)
      write.inverse = nodeFields(next, before)
    }
    state.nodes.set(id, write)
    if (
      !previous ||
      !next ||
      previous.parentId !== next.parentId ||
      !equal(childrenOf(previous), childrenOf(next))
    ) {
      state.topology.add(id)
      for (const node of [previous, next]) {
        if (node?.parentId) state.topology.add(node.parentId as AnyNodeId)
        for (const child of childrenOf(node)) state.topology.add(child)
      }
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
  private writeRoots(ids: readonly AnyNodeId[]): void {
    if (equal(this.rootIds, ids)) return
    const state = this.active!
    const previous = this.rootIds
    state.undo.push(() => {
      this.rootIds = previous
    })
    this.rootIds = own(ids)
    state.writes++
    state.roots = { before: state.roots?.before ?? previous, after: this.rootIds }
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
  ): DocumentCommit | null {
    const patch = emptyPatch(),
      inverse = emptyPatch()
    const changedIds = new Set<AnyNodeId>()
    const positions = new Map<string, Map<AnyNodeId, number>>()
    const position = (node: AnyNode, before: boolean): number => {
      const key = `${before}:${node.parentId ?? ''}`
      let index = positions.get(key)
      if (!index) {
        const parentId = node.parentId as AnyNodeId | null
        const parent =
          parentId && state.nodes.has(parentId)
            ? state.nodes.get(parentId)![before ? 'before' : 'after']
            : parentId
              ? this.get(parentId)
              : undefined
        const siblings = parentId
          ? childrenOf(parent)
          : before
            ? (state.roots?.before ?? this.rootIds)
            : this.rootIds
        index = new Map(siblings.map((child, i) => [child, i]))
        positions.set(key, index)
      }
      return index.get(node.id) ?? -1
    }
    for (const [nodeId, write] of state.nodes) {
      const { before, after } = write
      if (equal(before, after)) continue
      changedIds.add(nodeId)
      if (!before && after) {
        patch.nodeCreates.push({ node: after, position: position(after, false) })
        inverse.nodeDeletes.push({ node: after, position: position(after, false) })
      } else if (before && !after) {
        patch.nodeDeletes.push({ node: before, position: position(before, true) })
        inverse.nodeCreates.push({ node: before, position: position(before, true) })
      } else if (before && after) {
        patch.nodeUpdates.push(write.forward!)
        inverse.nodeUpdates.push(write.inverse!)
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
    if (state.roots && !equal(state.roots.before, state.roots.after)) {
      patch.rootNodeIds = state.roots.after
      inverse.rootNodeIds = state.roots.before
    }
    if (state.plugins && !equal(state.plugins.before, state.plugins.after)) {
      patch.pluginInstallState = state.plugins.after
      inverse.pluginInstallState = state.plugins.before
    }
    if (
      !changedIds.size &&
      !patch.collectionChanges?.length &&
      !patch.materialChanges.length &&
      !patch.rootNodeIds &&
      !patch.pluginInstallState
    )
      return null
    return freeze({
      ...meta,
      id,
      base,
      revision,
      patch,
      inverse,
      changedIds: readonlySet(changedIds),
    })
  }
  private writePatch(patch: DocumentPatch): void {
    for (const { node } of patch.nodeDeletes) {
      if (!this.nodes.has(node.id)) throw new Error(`Missing node: ${node.id}`)
      this.writeNode(node.id, undefined)
    }
    for (const { node } of patch.nodeCreates) {
      if (this.nodes.has(node.id)) throw new Error(`Duplicate node: ${node.id}`)
      this.writeNode(node.id, own(node))
    }
    for (const { id, data, removeFields } of patch.nodeUpdates) {
      const node = this.requireNode(id)
      const next = updateFields(node, data as Record<string, unknown>, removeFields)
      if (next.id !== id) throw new Error('A node id cannot change')
      this.writeNode(id, own(next))
    }
    for (const { id, children } of patch.childOrders ?? []) {
      const node = this.requireNode(id)
      this.writeNode(id, own({ ...node, children: [...children] } as AnyNode))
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
  private validate(state: Transaction): void {
    for (const [id, { after }] of state.nodes) {
      if (
        after &&
        (after.id !== id ||
          typeof after.type !== 'string' ||
          !(after.parentId === null || typeof after.parentId === 'string'))
      )
        throw new Error(`Invalid node identity or parent: ${id}`)
      if (!after && this.indexes.memberships.has(id))
        throw new Error(`Deleted node remains in a collection: ${id}`)
    }
    for (const id of state.topology) {
      const node = this.nodes.get(id)
      if (!node) {
        if (this.indexes.parent.has(id)) throw new Error(`Deleted parent still has children: ${id}`)
        continue
      }
      const children = childrenOf(node)
      const expected = this.indexes.parent.get(id)
      if (
        new Set(children).size !== children.length ||
        children.length !== (expected?.size ?? 0) ||
        children.some((child) => !expected?.has(child))
      )
        throw new Error(`Inconsistent child order: ${id}`)
      const seen = new Set<AnyNodeId>([id])
      let parentId = node.parentId as AnyNodeId | null
      while (parentId) {
        if (seen.has(parentId)) throw new Error('Parent cycle')
        seen.add(parentId)
        parentId = this.requireNode(parentId).parentId as AnyNodeId | null
      }
    }
    if (state.roots || state.topology.size) {
      const expected = this.indexes.parent.get(null)
      if (
        new Set(this.rootIds).size !== this.rootIds.length ||
        this.rootIds.length !== (expected?.size ?? 0) ||
        this.rootIds.some((id) => !expected?.has(id))
      )
        throw new Error('Inconsistent root order')
    }
    for (const { after } of state.collections.values())
      if (after) {
        if (new Set(after.nodeIds).size !== after.nodeIds.length)
          throw new Error('Duplicate collection membership')
        for (const id of after.nodeIds) this.requireNode(id)
      }
  }
  private attach(id: AnyNodeId, parentId: AnyNodeId | null, position?: number): void {
    const siblings = parentId ? this.children(parentId) : this.rootIds
    const next = siblings.filter((child) => child !== id)
    const at = position === undefined ? next.length : position
    if (!Number.isInteger(at) || at < 0 || at > next.length)
      throw new Error('Invalid sibling position')
    next.splice(at, 0, id)
    if (parentId)
      this.writeNode(parentId, own({ ...this.requireNode(parentId), children: next } as AnyNode))
    else this.writeRoots(next)
  }
  private detach(id: AnyNodeId, parentId: AnyNodeId | null): void {
    if (parentId) {
      const parent = this.requireNode(parentId)
      this.writeNode(
        parentId,
        own({
          ...parent,
          children: this.children(parentId).filter((child) => child !== id),
        } as AnyNode),
      )
    } else this.writeRoots(this.rootIds.filter((child) => child !== id))
  }
  private setCollection(collection: Collection | undefined, id: CollectionId): void {
    const before = this.collections.get(id)
    const oldMembers = new Set(before?.nodeIds ?? [])
    const newMembers = new Set(collection?.nodeIds ?? [])
    for (const nodeId of new Set([...oldMembers, ...newMembers])) {
      const node = this.requireNode(nodeId)
      if (oldMembers.has(nodeId) === newMembers.has(nodeId)) continue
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
      byCollection: guard((id) => this.byCollection(id)),
      roots: guard(() => this.roots()),
      children: guard((id) => this.children(id)),
      getCollection: guard((id) => this.getCollection(id)),
      getMaterial: guard((id) => this.getMaterial(id)),
      installedPlugins: guard(() => this.installedPlugins()),
      createNode: guard((node, parentId, position) => {
        if (this.nodes.has(node.id)) throw new Error(`Duplicate node: ${node.id}`)
        const parent = parentId ?? (node.parentId as AnyNodeId | null)
        if (parent) this.requireNode(parent)
        this.writeNode(node.id, own({ ...node, parentId: parent } as AnyNode))
        this.attach(node.id, parent, position)
      }),
      createNodes: guard((ops) => {
        // Insert first, so a batch may refer to a parent declared later in that batch.
        for (const { node, parentId } of ops) {
          if (this.nodes.has(node.id)) throw new Error(`Duplicate node: ${node.id}`)
          this.writeNode(node.id, own({ ...node, parentId: parentId ?? node.parentId } as AnyNode))
        }
        for (const { node, parentId, collectionIds } of ops) {
          this.attach(node.id, parentId ?? (node.parentId as AnyNodeId | null))
          for (const id of collectionIds ?? []) tx.addToCollection(id, [node.id])
        }
      }),
      updateNode: guard((id, data, removeFields = []) => {
        const before = this.requireNode(id)
        let next = updateFields(before, data as Record<string, unknown>, removeFields)
        if (next.id !== id) throw new Error('A node id cannot change')
        if (next.parentId !== before.parentId) {
          tx.reparentNode(id, next.parentId as AnyNodeId | null)
          next = updateFields(this.requireNode(id), data as Record<string, unknown>, removeFields)
        }
        this.writeNode(id, own(next))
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
          if (seen.has(current)) throw new Error('Parent cycle')
          seen.add(current)
          ordered.push(current)
          pending.push(...(this.indexes.parent.get(current) ?? []))
        }
        for (const current of ordered.reverse()) {
          for (const collectionId of [...(this.indexes.memberships.get(current) ?? [])])
            tx.removeFromCollection(collectionId, [current])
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
        const node = this.requireNode(id)
        let ancestor = parentId
        const seen = new Set([id])
        while (ancestor) {
          if (seen.has(ancestor)) throw new Error('Parent cycle')
          seen.add(ancestor)
          ancestor = this.requireNode(ancestor).parentId as AnyNodeId | null
        }
        this.detach(id, node.parentId as AnyNodeId | null)
        this.writeNode(id, own({ ...node, parentId } as AnyNode))
        this.attach(id, parentId, position)
      }),
      reorderChildren: guard((id, children) => {
        this.writeNode(id, own({ ...this.requireNode(id), children: [...children] } as AnyNode))
      }),
      reorderRoots: guard((ids) => this.writeRoots(ids)),
      createCollection: guard((name, nodeIds = []) => {
        const id: CollectionId = `collection_${crypto.randomUUID()}`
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
