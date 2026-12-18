import { type StateCreator, type StoreApi, type UseBoundStore, useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { HistoryToken } from '../document/history'
import { materializeNodes } from '../document/history-view'
import type { SceneDocument } from '../document/scene-document'
import type { CommitMeta, DocumentCommit, DocumentTx } from '../document/types'
import { equal } from '../document/values'
import { supportsIntent } from '../intent/bindings'
import { authoredHistoryPatch } from '../intent/history'
import { recordEdits } from '../runtime/record-edits'
import type { CollectionId } from '../schema/collections'
import { isElementNode } from '../schema/element-classes'
import type { SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import {
  activeSceneCommitAuthor,
  activeSceneCommitNodeIds,
  discardSceneDerivedWrites,
  isApplyingRemoteSceneChange,
  notifySceneCommit,
  resetSceneHistoryPauseDepth,
  runAsSceneHistoryRestore,
  runSceneWriteGuards,
  runWithSceneCommitNodeIds,
  type SceneSnapshot,
  sceneSnapshotBoundary,
} from './history-control'
import {
  clearSceneHistoryDrafts,
  hasSceneHistoryDrafts,
  withDraftsRestored,
} from './history-drafts'
import { getHistoryDirtyNodeIds } from './history-invalidation'
import { documentForEnvironment } from './scene-document-owner'
import type { SceneEnvironment } from './scene-environment'
import { invalidatePendingHydration, isHydrationNormalization } from './scene-hydration'
import { patchIsEmpty, snapshotPatch } from './snapshot-patch'
import type { SceneState } from './use-scene'

export type TemporalSceneState = {
  pastStates: SceneSnapshot[]
  futureStates: SceneSnapshot[]
  isTracking: boolean
  createdNodeIdsSince(entry: SceneSnapshot): AnyNodeId[]
  pause(): void
  resume(): void
  clear(): void
  undo(steps?: number): void
  redo(steps?: number): void
  setOnSave(callback: ((before: SceneSnapshot, after: SceneSnapshot) => void) | undefined): void
}
export type DocumentSceneStore = UseBoundStore<StoreApi<SceneState>> & {
  temporal: StoreApi<TemporalSceneState>
  /** Staged immutable views and changed ids; derived writes join the initiating commit. */
  subscribeChanges(
    listener: (state: SceneState, previous: SceneState, changedIds: ReadonlySet<AnyNodeId>) => void,
  ): () => void
  document: SceneDocument
  diagnostics: { fullDiffs: number }
  transaction<T>(run: () => T, meta?: CommitMeta & { publish?: boolean }): T
  amendHistory<T>(run: () => T): T
}
const documentKeys = [
  'nodes',
  'rootNodeIds',
  'collections',
  'materials',
  'installedPlugins',
  'hasExplicitPluginInstallState',
  'familyVersions',
  'quarantine',
] as const
const children = (node?: AnyNode): AnyNodeId[] =>
  node && 'children' in node && Array.isArray(node.children) ? (node.children as AnyNodeId[]) : []

const materializedRecords = new WeakMap<object, object>()
function materialized<T extends object>(record: T): T {
  let value = materializedRecords.get(record)
  if (!value) {
    value = { ...record }
    materializedRecords.set(record, value)
  }
  return value as T
}
const boundaries = new WeakMap<object, SceneState>()
function publicState(state: SceneState): SceneState {
  const cached = boundaries.get(state)
  if (cached) return cached
  const result = { ...state }
  for (const key of ['nodes', 'collections', 'materials'] as const) {
    let value: (typeof state)[typeof key] | undefined
    Object.defineProperty(result, key, {
      enumerable: true,
      get: () =>
        (value ??= key === 'nodes' ? materializeNodes(state.nodes) : materialized(state[key])),
    })
  }
  boundaries.set(state, result)
  return result
}
function snapshotOf(state: SceneSnapshot): SceneSnapshot {
  const result = {} as SceneSnapshot
  for (const key of documentKeys) {
    let value: unknown,
      read = false
    Object.defineProperty(result, key, {
      enumerable: true,
      get: () => {
        if (!read) {
          const source = state[key]
          value = source
          read = true
        }
        return value
      },
    })
  }
  return result
}

/** The permissive store boundary is normalized inside one strict document transaction. */
function writeState(tx: DocumentTx, before: SceneState, patch: Partial<SceneState>) {
  const nodes = patch.nodes
  if (nodes && nodes !== before.nodes) {
    const changed = recordEdits(nodes, before.nodes)
    const ids = changed
      ? ([...changed.keys()] as AnyNodeId[])
      : ([...new Set([...Object.keys(before.nodes), ...Object.keys(nodes)])] as AnyNodeId[])
    const touched = ids.filter((id) => !equal(before.nodes[id], nodes[id]))
    const creates = touched.filter((id) => nodes[id] && !tx.get(id))
    tx.createNodes(
      creates.map((id) => {
        const node = nodes[id]!
        return {
          node: {
            ...node,
            id,
            parentId: node.parentId && nodes[node.parentId as AnyNodeId] ? node.parentId : null,
            ...('children' in node ? { children: [] } : {}),
          } as AnyNode,
        }
      }),
    )
    for (const id of touched) {
      const node = nodes[id]
      const current = tx.get(id)
      if (!node || !current) continue
      const data: Record<string, unknown> = {}
      const remove: string[] = []
      for (const key of new Set([...Object.keys(current), ...Object.keys(node)])) {
        if (key === 'children' || key === 'id') continue
        const value = (node as Record<string, unknown>)[key]
        if (key === 'parentId') {
          const parentId = value && nodes[value as AnyNodeId] ? value : null
          if ((current.parentId ?? null) !== parentId) data[key] = parentId
        } else if (!Object.hasOwn(node, key)) {
          if (key in current) remove.push(key)
        } else if (
          !Object.hasOwn(current, key) ||
          !equal((current as Record<string, unknown>)[key], value)
        )
          data[key] = value
      }
      if (Object.keys(data).length || remove.length)
        tx.updateNode(id, data as Partial<AnyNode>, remove)
    }
    // A split legacy parent/child write may omit the reciprocal side. Explicit child order wins
    // only where that child did not itself move in this write.
    for (const id of touched) {
      const node = nodes[id]
      if (!node) continue
      if (!equal(children(before.nodes[id]), children(node))) {
        const desired = new Set(children(node))
        for (const childId of changed ? children(before.nodes[id]) : []) {
          if (
            !desired.has(childId) &&
            tx.get(childId)?.parentId === id &&
            nodes[childId] &&
            (nodes[childId]?.parentId ?? null) === (before.nodes[childId]?.parentId ?? null)
          )
            tx.reparentNode(childId, null)
        }
        for (const childId of desired) {
          const child = tx.get(childId)
          if (
            child &&
            child.parentId !== id &&
            (nodes[childId]?.parentId ?? null) === (before.nodes[childId]?.parentId ?? null)
          )
            tx.reparentNode(childId, id)
        }
      }
    }
    for (const id of touched) if (!nodes[id]) tx.deleteNode(id)
    for (const id of touched) {
      const node = nodes[id]
      if (!node || !tx.get(id)) continue
      if ('children' in node && Array.isArray(node.children)) {
        const wanted = children(node).filter((childId) => tx.get(childId)?.parentId === id)
        const order = [...new Set([...wanted, ...tx.children(id)])]
        if (!equal(order, tx.children(id))) tx.reorderChildren(id, order)
      } else if (
        !('children' in node) &&
        'children' in (before.nodes[id] ?? {}) &&
        tx.children(id).length === 0
      ) {
        tx.updateNode(id, {}, ['children'])
      }
    }
  }
  if (patch.rootNodeIds && patch.rootNodeIds !== before.rootNodeIds) {
    const roots = tx.roots()
    const requested = patch.rootNodeIds.filter((id) => tx.get(id) && !tx.get(id)!.parentId)
    const order = [...new Set([...requested, ...roots])]
    if (!equal(order, roots)) tx.reorderRoots(order)
  }
  if (patch.collections && patch.collections !== before.collections) {
    const ids =
      recordEdits(patch.collections, before.collections)?.keys() ??
      new Set([...Object.keys(before.collections), ...Object.keys(patch.collections)])
    for (const key of ids) {
      const id = key as CollectionId,
        collection = patch.collections[id]
      if (equal(before.collections[id], collection)) continue
      if (collection)
        tx.setCollection({
          ...collection,
          nodeIds: collection.nodeIds.filter((nodeId) => tx.get(nodeId)),
        })
      else tx.deleteCollection(id)
    }
  }
  if (patch.materials && patch.materials !== before.materials) {
    for (const key of new Set([
      ...Object.keys(before.materials),
      ...Object.keys(patch.materials),
    ])) {
      const id = key as SceneMaterialId,
        material = patch.materials[id]
      if (equal(before.materials[id], material)) continue
      if (material) tx.addSceneMaterial(material)
      else tx.removeSceneMaterial(id)
    }
  }
  if ('installedPlugins' in patch || 'hasExplicitPluginInstallState' in patch)
    tx.setInstalledPlugins(patch.installedPlugins ?? before.installedPlugins, {
      explicit: patch.hasExplicitPluginInstallState ?? before.hasExplicitPluginInstallState,
    })
}

export function createDocumentFacade(
  environment: SceneEnvironment,
  config: StateCreator<SceneState>,
  projectSnapshot: (state: SceneSnapshot, freshIds: Iterable<AnyNodeId>) => SceneSnapshot,
): DocumentSceneStore {
  const document = documentForEnvironment(environment)
  const diagnostics = { fullDiffs: 0 }
  const freshDrafts = new Set<AnyNodeId>()
  let projectedCommit: DocumentCommit | null | undefined
  let projectedBefore: SceneSnapshot | undefined
  let projectedAfter: SceneSnapshot | undefined
  let state: SceneState
  let initial: SceneState
  let forcedMeta: (CommitMeta & { publish?: boolean }) | undefined
  let transactionMeta: CommitMeta | undefined
  let transactionDepth = 0
  let compatibilityDepth = 0
  let dispatching = false
  let loading: false | 'default' | 'snapshot' = false
  const pendingLoadWrites: (() => void)[] = []
  let paused = false
  let ownsDocumentPause = false
  let beforeTransaction: SceneState
  let lastDispatched: SceneState
  let onSave: TemporalSceneState['setOnSave'] extends (callback: infer T) => void ? T : never
  const listeners = new Set<(state: SceneState, previous: SceneState) => void>()
  const setView = () => {
    const view = document.retainedView()
    if (documentKeys.some((key) => state[key] !== view[key]))
      state = {
        ...state,
        ...view,
        hasExplicitPluginInstallState: view.hasExplicitPluginInstallState ?? false,
      }
  }
  const dispatch = () => {
    const previous = lastDispatched
    const next = state
    if (next === previous) return
    lastDispatched = next
    const wasDispatching = dispatching
    dispatching = true
    try {
      // Legacy derivations may rejoin at the end of this notification, after room detection.
      for (const listener of listeners) listener(state, previous)
    } finally {
      dispatching = wasDispatching
    }
  }
  const transact = <T>(run: () => T): T => {
    if (transactionDepth) return run()
    beforeTransaction = state
    projectedCommit = undefined
    projectedBefore = undefined
    projectedAfter = undefined
    lastDispatched = state
    transactionDepth++
    try {
      transactionMeta = {
        origin: isApplyingRemoteSceneChange() ? 'host' : 'local',
        author: activeSceneCommitAuthor(),
        history: paused ? 'ignore' : 'record',
        ...forcedMeta,
      }
      const { result, commit } = document.transact(transactionMeta, () => run())
      if (!commit) {
        dispatch()
        discardSceneDerivedWrites()
      }
      return result
    } catch (error) {
      state = beforeTransaction
      throw error
    } finally {
      transactionDepth--
      transactionMeta = undefined
      if (!transactionDepth && ownsDocumentPause && !paused) {
        ownsDocumentPause = false
        document.history.resume()
      }
    }
  }
  const write: StoreApi<SceneState>['setState'] = (partial, replace) => {
    if (loading && dispatching) {
      pendingLoadWrites.push(() => write(partial as SceneState, replace as true))
      return
    }
    const before = state
    const patch = typeof partial === 'function' ? partial(state) : partial
    if (patch === state) return
    if (patch.nodes && patch.nodes !== state.nodes) {
      const ids =
        recordEdits(patch.nodes, state.nodes)?.keys() ??
        new Set([...Object.keys(state.nodes), ...Object.keys(patch.nodes)])
      for (const key of ids) {
        const id = key as AnyNodeId
        const node = patch.nodes[id]
        if ((node?.metadata as Record<string, unknown> | undefined)?.isNew === true)
          freshDrafts.add(id)
        else freshDrafts.delete(id)
      }
    }
    const documentChanged = documentKeys.some((key) => key in patch && patch[key] !== state[key])
    if (!documentChanged) {
      state = replace ? (patch as SceneState) : { ...state, ...patch }
      if (!transactionDepth && !dispatching) {
        lastDispatched = before
        dispatch()
      }
      return
    }
    if (!isHydrationNormalization()) {
      invalidatePendingHydration()
      if (state.hydrationToken) state = { ...state, hydrationToken: null }
    }
    if (loading) {
      const target = { ...state, ...patch }
      const previousTransaction = beforeTransaction,
        previousDispatch = lastDispatched
      state = target
      beforeTransaction = before
      lastDispatched = before
      try {
        document.load(snapshotOf(publicState(target)))
      } catch (error) {
        state = before
        beforeTransaction = previousTransaction
        lastDispatched = previousDispatch
        throw error
      }
      paused = false
      ownsDocumentPause = false
      resetSceneHistoryPauseDepth(store)
      clearSceneHistoryDrafts()
      temporal.setState({ isTracking: true })
      return
    }
    transact(() => {
      if (transactionMeta && !transactionMeta.author)
        transactionMeta.author = activeSceneCommitAuthor()
      const previousState = state
      document.transact({ origin: 'local', history: 'record' }, (tx) =>
        writeState(tx, state, patch),
      )
      state = { ...state, ...patch }
      setView()
      if (
        !compatibilityDepth &&
        documentKeys.every((key) => state[key] === previousState[key]) &&
        Object.keys(patch).every(
          (key) => state[key as keyof SceneState] === previousState[key as keyof SceneState],
        )
      )
        state = previousState
      if (dispatching) dispatch()
      else document.flushSettlers()
    })
  }
  const api: StoreApi<SceneState> = {
    getState: () => {
      environment.assertActive()
      return publicState(state)
    },
    getInitialState: () => publicState(initial),
    setState: ((partial, replace) =>
      environment.run(() => {
        if (loading && dispatching) {
          pendingLoadWrites.push(() => api.setState(partial as SceneState, replace as true))
          return
        }
        const publicBefore = publicState(state)
        const patch = typeof partial === 'function' ? partial(publicBefore) : partial
        if (patch === publicBefore) return
        if (documentKeys.some((key) => key in patch && patch[key] !== state[key]))
          diagnostics.fullDiffs++
        compatibilityDepth++
        try {
          write(patch as SceneState, replace as true)
        } finally {
          compatibilityDepth--
        }
      })) as StoreApi<SceneState>['setState'],
    subscribe: (listener) => {
      const wrapped = (next: SceneState, previous: SceneState) =>
        listener(publicState(next), publicState(previous))
      listeners.add(wrapped)
      return () => {
        listeners.delete(wrapped)
      }
    },
  }
  // Fast Refresh wraps inline hook calls in a signature function that returns
  // undefined in Turbopack workers. Keep the callable store out of that wrapper.
  const readBoundStore = useStore
  const boundStore = ((selector = (value: SceneState) => value) =>
    readBoundStore(api, selector)) as UseBoundStore<StoreApi<SceneState>>
  const store = Object.assign(boundStore, api) as DocumentSceneStore
  store.subscribeChanges = (listener) => {
    const wrapped = (next: SceneState, previous: SceneState) => {
      const ids = activeSceneCommitNodeIds()
      if (ids) listener(next, previous, ids)
    }
    listeners.add(wrapped)
    return () => {
      listeners.delete(wrapped)
    }
  }
  store.document = document
  store.diagnostics = diagnostics
  store.transaction = (run, meta) =>
    environment.run(() => {
      const previous = forcedMeta
      forcedMeta = meta ?? previous
      try {
        return transact(run)
      } finally {
        forcedMeta = previous
      }
    })
  store.amendHistory = (run) =>
    environment.run(() =>
      document.history.amend(() => store.transaction(run, { origin: 'local', history: 'record' })),
    )
  const tokens = new WeakMap<HistoryToken, SceneSnapshot>()
  const tokenByView = new WeakMap<SceneSnapshot, HistoryToken>()
  const tokenFor = (token: HistoryToken): SceneSnapshot => {
    let result = tokens.get(token)
    if (!result) {
      result = {} as SceneSnapshot
      for (const key of documentKeys)
        Object.defineProperty(result, key, {
          enumerable: true,
          get: () => document.history.materialize(token)[key],
        })
      Object.defineProperty(result, 'id', { value: token.id })
      Object.freeze(result)
      tokens.set(token, result)
      tokenByView.set(result, token)
    }
    return result
  }
  const temporal = createStore<TemporalSceneState>(() => ({
    pastStates: [],
    futureStates: [],
    isTracking: true,
    createdNodeIdsSince: (entry) => {
      const token = tokenByView.get(entry)
      return token
        ? document.history.createdNodeIdsSince(token).filter((id) => document.get(id))
        : []
    },
    pause: () =>
      environment.run(() => {
        if (paused) return
        paused = true
        if (!transactionDepth && !dispatching) {
          ownsDocumentPause = true
          document.history.pause()
        }
        temporal.setState({ isTracking: false })
      }),
    resume: () =>
      environment.run(() => {
        if (!paused) return
        paused = false
        if (ownsDocumentPause && !transactionDepth && !dispatching) {
          ownsDocumentPause = false
          document.history.resume()
        }
        temporal.setState({ isTracking: true })
        if (transactionDepth && !dispatching && !isApplyingRemoteSceneChange()) {
          state = { ...state }
          document.flushSettlers()
        }
      }),
    clear: () =>
      environment.run(() => {
        document.history.clear()
        ownsDocumentPause = false
        paused = false
        temporal.setState({ isTracking: true })
      }),
    undo: (steps = 1) => jump('undo', steps),
    redo: (steps = 1) => jump('redo', steps),
    setOnSave: (callback) => {
      onSave = callback
    },
  }))
  const jump = (kind: 'undo' | 'redo', steps: number) =>
    environment.run(() => {
      runSceneWriteGuards(store)
      beforeTransaction = state
      lastDispatched = state
      projectedCommit = undefined
      projectedBefore = undefined
      projectedAfter = undefined
      try {
        runAsSceneHistoryRestore(() => document.history[kind](steps))
      } catch (error) {
        state = beforeTransaction
        throw error
      }
    })
  const setTemporal = temporal.setState
  temporal.setState = ((partial, replace) =>
    environment.run(() => {
      const next = typeof partial === 'function' ? partial(temporal.getState()) : partial
      if ('pastStates' in next || 'futureStates' in next) {
        const current = temporal.getState()
        const resolve = (entry: SceneSnapshot) => {
          const token = tokenByView.get(entry)
          if (!token) throw new Error('Temporal history accepts retained entry tokens')
          return token
        }
        document.history.replace(
          (next.pastStates ?? current.pastStates).map(resolve),
          (next.futureStates ?? current.futureStates).map(resolve),
        )
      }
      if ('isTracking' in next && paused === next.isTracking) {
        if (next.isTracking) temporal.getState().resume()
        else temporal.getState().pause()
      }
      setTemporal(next as TemporalSceneState, replace as true)
    })) as typeof temporal.setState
  store.temporal = temporal
  document.history.project = (record) => {
    const { commit } = record
    // A fresh draft can leave without a store write (undo, a direct document commit); a stale id
    // would send every later commit through the projection against an older store state.
    for (const id of freshDrafts) {
      const isNew = (nodes: SceneState['nodes']) =>
        (nodes[id]?.metadata as Record<string, unknown> | undefined)?.isNew === true
      if (!isNew(beforeTransaction.nodes) && !isNew(state.nodes)) freshDrafts.delete(id)
    }
    const beforeHasFreshDraft = [...commit.changedIds].some(
      (id) =>
        (beforeTransaction.nodes[id]?.metadata as Record<string, unknown> | undefined)?.isNew ===
        true,
    )
    if (freshDrafts.size || beforeHasFreshDraft || hasSceneHistoryDrafts()) {
      const freshIds = new Set([...freshDrafts, ...commit.changedIds])
      const before = projectSnapshot(snapshotOf(beforeTransaction), freshIds)
      const after = projectSnapshot(snapshotOf(state), freshIds)
      const ids = new Set(commit.changedIds)
      for (const [view, base] of [
        [before, beforeTransaction],
        [after, state],
      ] as const)
        for (const id of recordEdits(view.nodes, base.nodes)?.keys() ?? []) ids.add(id as AnyNodeId)
      const patch = authoredHistoryPatch(
        snapshotPatch(before, after, ids),
        (id) => before.nodes[id],
        (id) => after.nodes[id],
      )
      if (patchIsEmpty(patch)) {
        projectedCommit = null
        return null
      }
      projectedBefore = before
      projectedAfter = after
      projectedCommit = {
        ...commit,
        patch,
        inverse: authoredHistoryPatch(
          snapshotPatch(after, before, ids),
          (id) => after.nodes[id],
          (id) => before.nodes[id],
        ),
      }
      const retainedBefore = sceneSnapshotBoundary(before)
      const retainedAfter = sceneSnapshotBoundary(after)
      return { commit: projectedCommit, before: () => retainedBefore, after: () => retainedAfter }
    }
    const onlyImages = (patch: typeof commit.patch) => ({
      ...patch,
      nodeUpdates: patch.nodeUpdates.filter(
        (update) =>
          Object.keys(update.data).some((key) => key !== 'source.images') ||
          update.removeFields.some((key) => key !== 'source.images'),
      ),
    })
    const patch = onlyImages(commit.patch)
    if (patchIsEmpty(patch)) {
      projectedCommit = null
      return null
    }
    return { ...record, commit: { ...commit, patch, inverse: onlyImages(commit.inverse) } }
  }
  document.history.subscribe(() => {
    const entries = document.history.entries()
    const current = temporal.getState()
    const past = entries.past.map(tokenFor),
      future = entries.future.map(tokenFor)
    const same = (a: SceneSnapshot[], b: SceneSnapshot[]) =>
      a.length === b.length && a.every((token, i) => token === b[i])
    setTemporal({
      pastStates: same(past, current.pastStates) ? current.pastStates : past,
      futureStates: same(future, current.futureStates) ? current.futureStates : future,
    })
  })
  document.registerSettler(
    (commit, tx) => {
      if ((commit.kind === 'undo' || commit.kind === 'redo') && hasSceneHistoryDrafts()) {
        const view = document.retainedView()
        const durable = projectSnapshot(view, freshDrafts)
        const restored =
          withDraftsRestored(beforeTransaction.nodes, durable.nodes, view.nodes) ?? durable.nodes
        writeState(tx, { ...state, ...view } as SceneState, { nodes: restored })
        const restoreIds = new Set([...commit.changedIds, ...(recordEdits(restored)?.keys() ?? [])])
        for (const id of restoreIds) {
          const node = tx.get(id as AnyNodeId)
          if (!node) continue
          if (!node.parentId || tx.get(node.parentId as AnyNodeId)) continue
          let parentId = beforeTransaction.nodes[node.parentId as AnyNodeId]
            ?.parentId as AnyNodeId | null
          while (parentId && !tx.get(parentId))
            parentId = beforeTransaction.nodes[parentId]?.parentId as AnyNodeId | null
          tx.reparentNode(node.id, parentId ?? null)
        }
      }
      setView()
      if (commit.kind === 'undo' || commit.kind === 'redo') {
        for (const id of getHistoryDirtyNodeIds(
          beforeTransaction.nodes,
          state.nodes,
          commit.changedIds,
        ))
          state.markDirty(id)
        for (const id of commit.changedIds) if (!state.nodes[id]) state.clearDirty(id)
      }
      const seen = new Set<AnyNodeId>()
      const invalidate = (id: AnyNodeId) => {
        if (seen.has(id)) return
        seen.add(id)
        const previous = beforeTransaction?.nodes[id]
        if (isElementNode(previous) && previous.hostedBy) invalidate(previous.hostedBy.hostId)
        const node = document.get(id)
        if (supportsIntent(node)) state.markDirty(id)
        if (node?.type === 'element-type') {
          for (const user of document.byType(id)) invalidate(user.id)
        } else if (isElementNode(node)) {
          if (node.hostedBy) invalidate(node.hostedBy.hostId)
          // Hosted frames may depend on a changed surface or placement of their parent.
          for (const child of document.byHost(id)) if (isElementNode(child)) invalidate(child.id)
        }
      }
      for (const id of commit.changedIds) invalidate(id)
      const notify = () => runWithSceneCommitNodeIds(commit.changedIds, dispatch)
      if (commit.kind !== 'edit') runAsSceneHistoryRestore(notify)
      else notify()
    },
    { replay: true },
  )
  document.registerIntentSettler(setView)
  document.subscribe((commit: DocumentCommit) => {
    environment.run(() => {
      const before = beforeTransaction
      if (commit.kind === 'load') {
        setView()
        runAsSceneHistoryRestore(() => runWithSceneCommitNodeIds(commit.changedIds, dispatch))
      }
      if (commit.kind === 'load') {
        if (loading === 'default')
          notifySceneCommit({
            origin: 'load',
            before: snapshotOf(before),
            current: snapshotOf(state),
            patch: commit.patch,
            inverse: commit.inverse,
          })
        return
      }
      if (projectedCommit === null && commit.kind === 'edit' && !forcedMeta?.publish) return
      if (
        forcedMeta?.publish !== false &&
        (forcedMeta?.publish ||
          commit.history === 'record' ||
          commit.kind === 'undo' ||
          commit.kind === 'redo')
      ) {
        notifySceneCommit({
          origin: commit.origin,
          ...(commit.author ? { author: commit.author } : {}),
          before: projectedBefore ?? snapshotOf(before),
          current: projectedAfter ?? snapshotOf(state),
          changedNodeIds: commit.changedIds,
          patch: projectedCommit?.patch ?? commit.patch,
          inverse: projectedCommit?.inverse ?? commit.inverse,
        })
        if (commit.kind === 'edit' && commit.history === 'record' && !document.history.isPaused())
          onSave?.(
            sceneSnapshotBoundary(snapshotOf(before)),
            sceneSnapshotBoundary(snapshotOf(state)),
          )
      }
    })
  })
  const actions = config(write, () => state, api)
  state = { ...actions }
  for (const [key, value] of Object.entries(actions)) {
    if (typeof value !== 'function') continue
    ;(state as unknown as Record<string, unknown>)[key] = (...args: unknown[]) =>
      environment.run(() => {
        if (key === 'setScene' || key === 'loadScene' || key === 'unloadScene') {
          const previous = loading
          const pendingStart = pendingLoadWrites.length
          loading = key === 'loadScene' ? 'default' : 'snapshot'
          let result: unknown
          try {
            result = (value as (...args: unknown[]) => unknown)(...args)
          } catch (error) {
            pendingLoadWrites.splice(pendingStart)
            throw error
          } finally {
            loading = previous
          }
          if (!loading && pendingLoadWrites.length) {
            const writes = pendingLoadWrites.splice(0)
            // Load observers run after commit, when the document rejects writes. Apply their
            // initialization in one published transaction once loading and history reset finish.
            store.transaction(
              () => {
                for (const apply of writes) apply()
              },
              { origin: 'local', history: 'ignore', publish: true },
            )
          }
          return result
        }
        return (value as (...args: unknown[]) => unknown)(...args)
      })
  }
  setView()
  initial = state
  lastDispatched = state
  return store
}
