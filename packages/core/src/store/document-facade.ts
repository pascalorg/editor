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
  deferSceneCommits,
  discardSceneDerivedWrites,
  isApplyingRemoteSceneChange,
  mergeAuthoredWrites,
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
  hasSceneInteraction,
  sceneDraftWriter,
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
  /** A user command skips a rejected entry after rollback. Programmatic jumps remain retryable. */
  replayStep(kind: 'undo' | 'redo', onRejected?: (error: unknown) => void): boolean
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
  /** Stable across automatic amendments, invalidated by edits, replay and loads. */
  editToken(): object
  /**
   * The host brought other people's changes into the scene under the edit `token` was read for.
   * It is still the last edit made here, so work waiting on it goes on. With `again`, what
   * followed it on the older scene is looked at again.
   */
  resumeEdit(token: object, again?: boolean): void
  onEditRepeated(listener: (token: object) => void): () => void
  amendHistory<T>(run: () => T, automatic?: boolean): T
  /** Run after all subscribers, or when the outer gesture resumes, before publication. */
  afterEdit(run: () => void): void
  /**
   * The nodes as they were when the edit now being followed began. A listener can hear of what
   * another one derived from an edit before it hears of the edit itself, so the `previous` it is
   * handed first may already be without what the edit removed.
   */
  nodesBeforeEdit(): SceneState['nodes']
  hasPendingDrafts(): boolean
  /** What is being placed for the first time: in the scene for the tools to draw, not in a save. */
  freshDraftIds(): AnyNodeId[]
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
  if ('familyVersions' in patch || 'quarantine' in patch)
    tx.setVersionFields({
      familyVersions: patch.familyVersions ?? before.familyVersions,
      quarantine: 'quarantine' in patch ? patch.quarantine : before.quarantine,
    })
  const nodes = patch.nodes
  if (nodes && nodes !== before.nodes) {
    const changed = recordEdits(nodes, before.nodes)
    const ids = changed
      ? ([...changed.keys()] as AnyNodeId[])
      : ([...new Set([...Object.keys(before.nodes), ...Object.keys(nodes)])] as AnyNodeId[])
    // Only the fields that differ are written below. A sparse update to a
    // record whose parent and child list are unchanged cannot affect order.
    const touched = ids.filter((id) => before.nodes[id] !== nodes[id])
    let reorder = false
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
      if (
        node.parentId !== current.parentId ||
        !before.nodes[id] ||
        ('children' in node ? node.children : undefined) !==
          ('children' in current ? current.children : undefined)
      )
        reorder = true
      const data: Record<string, unknown> = {}
      const remove: string[] = []
      for (const key of Object.keys(current))
        if (key !== 'children' && key !== 'id' && key !== 'parentId' && !Object.hasOwn(node, key))
          remove.push(key)
      if (!Object.hasOwn(node, 'parentId') && current.parentId != null) data.parentId = null
      for (const key of Object.keys(node)) {
        if (key === 'children' || key === 'id') continue
        const value = (node as Record<string, unknown>)[key]
        if (key === 'parentId') {
          const parentId = value && nodes[value as AnyNodeId] ? value : null
          if ((current.parentId ?? null) !== parentId) data[key] = parentId
        } else if (
          !Object.hasOwn(current, key) ||
          (!Object.is((current as Record<string, unknown>)[key], value) &&
            !equal((current as Record<string, unknown>)[key], value))
        )
          data[key] = value
      }
      if (Object.keys(data).length || remove.length)
        tx.updateNode(id, data as Partial<AnyNode>, remove)
    }
    // A split legacy parent/child write may omit the reciprocal side. Explicit child order wins
    // only where that child did not itself move in this write.
    if (reorder)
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
    if (reorder)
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
  // A draft can hide a whole subtree and attachments across several commits.
  // Carry the actual direct writes until the projection publishes those records.
  let draftWrites: DocumentCommit['patch']['authored']
  let projectedCommit: DocumentCommit | null | undefined
  let projectedBefore: SceneSnapshot | undefined
  let projectedAfter: SceneSnapshot | undefined
  let state: SceneState
  let initial: SceneState
  let forcedMeta: (CommitMeta & { publish?: boolean }) | undefined
  let transactionMeta: CommitMeta | undefined
  let transactionDepth = 0
  let replayingCursor = false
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
        quarantine: view.quarantine,
        familyVersions: view.familyVersions,
        hasExplicitPluginInstallState: view.hasExplicitPluginInstallState ?? false,
      }
  }
  const followers = new Set<() => void>()
  let draining = false
  const finishEdit = () => {
    if (draining || paused || document.isFlushingSettlers || !followers.size) return
    draining = true
    try {
      for (let round = 0; followers.size; round++) {
        if (round === 32) throw Error('Scene subscribers did not settle')
        const batch = [...followers]
        followers.clear()
        for (const run of batch) run()
      }
    } finally {
      draining = false
    }
  }
  const dispatch = () => {
    const previous = lastDispatched
    const next = state
    if (next === previous) {
      if (!dispatching) finishEdit()
      return
    }
    lastDispatched = next
    const wasDispatching = dispatching
    dispatching = true
    try {
      // Legacy derivations may rejoin at the end of this notification, after room detection.
      for (const listener of listeners) listener(state, previous)
      if (!wasDispatching) finishEdit()
    } finally {
      dispatching = wasDispatching
    }
  }
  // A pause suppresses undo entries. Coalesce durable changes until resume so
  // a preview followed by its restore never becomes a saved edit.
  let pending:
    | {
        before: SceneSnapshot
        current: SceneSnapshot
        ids: Set<AnyNodeId>
        author?: DocumentCommit['author']
        authored?: DocumentCommit['patch']['authored']
      }
    | undefined
  const publishPending = () => {
    const batch = pending
    pending = undefined
    if (batch)
      notifySceneCommit({
        origin: 'local',
        before: batch.before,
        current: batch.current,
        changedNodeIds: batch.ids,
        patch: {
          ...snapshotPatch(batch.before, batch.current, batch.ids),
          authored: batch.authored,
        },
        author: batch.author,
      })
  }
  const transact = <T>(run: () => T): T => {
    if (transactionDepth) return run()
    beforeTransaction = state
    projectedCommit = undefined
    projectedBefore = undefined
    projectedAfter = undefined
    lastDispatched = state
    const marks = state.dirtyNodes.size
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
      // What a refused write marked stands as it stood, or never came to exist: its marks are the
      // last ones in, and only a refusal pays for walking them.
      for (const id of [...state.dirtyNodes].slice(marks)) state.clearDirty(id)
      followers.clear()
      discardSceneDerivedWrites()
      throw error
    } finally {
      transactionDepth--
      transactionMeta = undefined
      if (!transactionDepth && ownsDocumentPause && !paused) {
        ownsDocumentPause = false
        document.history.resume()
        publishPending()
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
  // Next wraps inline hooks in a Fast Refresh call that can return undefined
  // inside a dev worker. Keep the store bound to the function itself.
  function useDocumentStore(selector = (value: SceneState) => value) {
    return useStore(api, selector)
  }
  const store = Object.assign(
    useDocumentStore as UseBoundStore<StoreApi<SceneState>>,
    api,
  ) as DocumentSceneStore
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
  store.afterEdit = (run) => {
    if (dispatching || paused || draining) followers.add(run)
    else run()
  }
  store.nodesBeforeEdit = () => (transactionDepth ? beforeTransaction : state).nodes
  store.freshDraftIds = () =>
    [...freshDrafts].filter((id) => state.nodes[id]?.metadata?.isNew === true)
  store.hasPendingDrafts = () =>
    store.freshDraftIds().length > 0 || environment.run(hasSceneInteraction)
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
  let amended: object | undefined
  let cause: object | undefined
  store.editToken = () => {
    const revision = document.revision()
    return revision === amended && cause ? cause : revision
  }
  const repeats = new Set<(token: object) => void>()
  store.resumeEdit = (token, again = false) =>
    environment.run(() => {
      amended = document.revision()
      cause = token
      if (again) for (const listener of [...repeats]) listener(token)
    })
  store.onEditRepeated = (listener) => {
    repeats.add(listener)
    return () => {
      repeats.delete(listener)
    }
  }
  let automaticAmendment = false
  store.amendHistory = (run, automatic = false) =>
    environment.run(() => {
      const token = store.editToken()
      const previous = automaticAmendment
      automaticAmendment = automatic
      try {
        if (automatic && !document.history.canUndo())
          return store.transaction(() => document.settling(run), {
            origin: 'local',
            history: 'ignore',
            publish: true,
          })
        return document.history.amend(() =>
          store.transaction(() => document.settling(run), { origin: 'local', history: 'record' }),
        )
      } finally {
        if (automatic) {
          amended = document.revision()
          cause = token
        }
        automaticAmendment = previous
      }
    })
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
        if (!transactionDepth && !dispatching && !draining) {
          const release = deferSceneCommits()
          try {
            if (ownsDocumentPause) {
              ownsDocumentPause = false
              document.history.resume()
              publishPending()
            }
            if (followers.size) {
              temporal.setState({ isTracking: true })
              store.amendHistory(() => {
                finishEdit()
                // A listener can change only transient state. Notify its
                // followers while their writes still belong to this edit.
                dispatch()
              })
            }
          } finally {
            release()
          }
        }
        if (!temporal.getState().isTracking) temporal.setState({ isTracking: true })
        if (transactionDepth && !dispatching && !isApplyingRemoteSceneChange()) {
          state = { ...state }
          document.flushSettlers()
        }
      }),
    clear: () =>
      environment.run(() => {
        publishPending()
        document.history.clear()
        ownsDocumentPause = false
        paused = false
        temporal.setState({ isTracking: true })
      }),
    replayStep: (kind, onRejected = () => {}) => jump(kind, 1, onRejected),
    undo: (steps = 1) => jump('undo', steps),
    redo: (steps = 1) => jump('redo', steps),
    setOnSave: (callback) => {
      onSave = callback
    },
  }))
  const jump = (kind: 'undo' | 'redo', steps: number, onRejected?: (error: unknown) => void) =>
    environment.run(() => {
      runSceneWriteGuards(store)
      beforeTransaction = state
      lastDispatched = state
      projectedCommit = undefined
      projectedBefore = undefined
      projectedAfter = undefined
      replayingCursor = true
      try {
        runAsSceneHistoryRestore(() => document.history[kind](steps))
      } catch (error) {
        state = beforeTransaction
        if (!onRejected) throw error
        const { past, future } = document.history.entries()
        document.history.replace(
          kind === 'undo' ? past.slice(0, -1) : past,
          kind === 'redo' ? future.slice(0, -1) : future,
        )
        onRejected(error)
        return false
      } finally {
        replayingCursor = false
        // Temporal observers may start the next interaction. Notify them once
        // the document has left the read-only history notification scope.
        publishCursor()
      }
      return true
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
    if (sceneDraftWriter()) {
      projectedCommit = null
      return null
    }
    const { commit } = record
    let freshIds: Set<AnyNodeId> | undefined
    for (const id of freshDrafts) {
      const current = state.nodes[id]?.metadata?.isNew === true
      if (current || beforeTransaction.nodes[id]?.metadata?.isNew === true) {
        freshIds ??= new Set()
        freshIds.add(id)
      }
      if (!current) freshDrafts.delete(id)
    }
    if (freshIds || hasSceneHistoryDrafts()) {
      freshIds ??= new Set()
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
      // A host write has no local authorship evidence. It cannot revoke
      // the direct writes hidden by an active placement.
      const authored =
        commit.patch.authored && draftWrites
          ? mergeAuthoredWrites(draftWrites, commit.patch.authored)
          : commit.patch.authored
      const carried = authored ?? draftWrites
      draftWrites =
        carried &&
        new Map(
          [...carried].filter(
            ([id]) => after.nodes[id as AnyNodeId] !== state.nodes[id as AnyNodeId],
          ),
        )
      if (patchIsEmpty(patch)) {
        projectedCommit = null
        return null
      }
      projectedBefore = before
      projectedAfter = after
      projectedCommit = {
        ...commit,
        patch: { ...patch, authored },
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
  const publishCursor = () => {
    const entries = document.history.entries()
    const current = temporal.getState()
    const past = entries.past.map(tokenFor),
      future = entries.future.map(tokenFor)
    const same = (a: SceneSnapshot[], b: SceneSnapshot[]) =>
      a.length === b.length && a.every((token, i) => token === b[i])
    const pastUnchanged = same(past, current.pastStates)
    const futureUnchanged = same(future, current.futureStates)
    if (pastUnchanged && futureUnchanged) return
    setTemporal({
      pastStates: pastUnchanged ? current.pastStates : past,
      futureStates: futureUnchanged ? current.futureStates : future,
    })
  }
  document.history.subscribe(() => {
    if (!replayingCursor) publishCursor()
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
      // Marked before anyone hears of it. Persisted rows can still carry a placement flag: only
      // a placement started in this document owns a draft, never a flag read from disk.
      const draftWriter = sceneDraftWriter()
      if (draftWriter) draftWriter(commit.changedIds, state)
      else if (commit.kind === 'edit')
        for (const id of commit.changedIds)
          if (!beforeTransaction.nodes[id] && state.nodes[id]?.metadata?.isNew === true)
            freshDrafts.add(id)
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
  document.setViewRefresher((repaired) => {
    setView()
    if (repaired)
      for (const id of repaired) if (state.nodes[id as AnyNodeId]) state.markDirty(id as AnyNodeId)
  })
  document.subscribe((commit: DocumentCommit) => {
    environment.run(() => {
      const before = beforeTransaction
      if (commit.kind === 'load') {
        freshDrafts.clear()
        draftWrites = undefined
        setView()
        runAsSceneHistoryRestore(() => runWithSceneCommitNodeIds(commit.changedIds, dispatch))
      }
      if (commit.kind === 'load') {
        pending = undefined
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
        paused &&
        commit.kind === 'edit' &&
        commit.origin === 'local' &&
        forcedMeta?.publish === undefined &&
        commit.history === 'ignore'
      ) {
        const current = projectedAfter ?? snapshotOf(state)
        const writes = (projectedCommit?.patch ?? commit.patch).authored
        const authored = pending ? mergeAuthoredWrites(pending.authored, writes) : writes
        pending ??= {
          before: projectedBefore ?? snapshotOf(before),
          current,
          ids: new Set(),
          author: commit.author,
        }
        pending.authored = authored
        pending.current = current
        for (const id of commit.changedIds) pending.ids.add(id)
        return
      }
      publishPending()
      if (
        forcedMeta?.publish !== false &&
        (forcedMeta?.publish ||
          commit.history === 'record' ||
          commit.kind === 'undo' ||
          commit.kind === 'redo')
      ) {
        notifySceneCommit({
          origin: commit.origin,
          ...(commit.kind === 'undo' || commit.kind === 'redo' ? { replay: commit.kind } : {}),
          ...(commit.author ? { author: commit.author } : {}),
          before: projectedBefore ?? snapshotOf(before),
          current: projectedAfter ?? snapshotOf(state),
          changedNodeIds: commit.changedIds,
          patch: automaticAmendment
            ? { ...(projectedCommit?.patch ?? commit.patch), automatic: true }
            : (projectedCommit?.patch ?? commit.patch),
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
