import type { StateCreator } from 'zustand'
import { planSceneOperationGraph } from '../document/operation-graph'
import { familyVersionFields } from '../ingress/family-versions'
import { getNodeChildIds } from '../ingress/legacy-scene'
import {
  normalizeScene,
  normalizeSceneSteps,
  parseStoredNode,
  type SceneVersionFields,
} from '../ingress/normalize-scene'
import { type LoadTasks, runLoadSteps } from '../ingress/steps'
import { authoredProjection } from '../intent/derived'
import { toSceneMaterialRef } from '../material-library'
import { getNodePluginId, isNodeKindEnabled, nodeRegistry } from '../registry/registry'
import { queryNodes } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import { BuildingNode, type GeometryScriptSource } from '../schema'
import type { Collection, CollectionId } from '../schema/collections'
import { generateCollectionId } from '../schema/collections'
import { LevelNode } from '../schema/nodes/level'
import { SiteNode } from '../schema/nodes/site'
import { SceneMaterial, type SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { DEFAULT_LEVEL_HEIGHT } from '../services/level-height'
import { ownsVerticalExtent } from '../systems/circulation'
import { registerNodeUpdateReconciliation } from '../systems/node-update-reconciliation'
import { liveBaseElevation } from '../systems/stair/stair-rise'
import { ensureSceneOpenings } from '../utils/ensure-scene-openings'
import * as nodeActions from './actions/node-actions'
import type { DerivedWriteOptions } from './derived-node-guard'
import { createDocumentFacade, type DocumentSceneStore } from './document-facade'
import {
  areSceneSnapshotsEqual,
  beginSceneHistoryPauseSession,
  getSceneHistoryPauseDepth,
  notifySceneCommit,
  pauseSceneHistory,
  resetSceneHistoryPauseDepth,
  resumeSceneHistory,
  runAsRemoteSceneChange,
  runSceneWriteGuards,
  type SceneCommitOrigin,
  type SceneSnapshot,
} from './history-control'
import {
  beginSceneHistoryDraft as beginSceneHistoryDraftIn,
  clearSceneHistoryDrafts,
  createdSceneHistoryDraftIds,
  type DraftWriter,
  hasSceneHistoryDrafts,
  hasSceneInteraction,
  holdDraftMaterials,
  noteSceneHistoryDraftWrite,
  runAsSceneDraftWrite,
  sceneHistoryDraftRevertUpdates as sceneHistoryDraftRevertUpdatesIn,
  settleSceneHistoryDrafts,
  usesSceneMaterial,
  withAdoptedDraftsAsOriginal,
  withoutDraftMaterials,
} from './history-drafts'
import { withoutSceneNodeAnnotations, writeSceneNodeFields } from './scene-annotations'
import {
  bindSceneEnvironment,
  liveSceneEnvironment,
  type SceneEnvironment,
  sceneEnvironmentOf,
} from './scene-environment'
import {
  invalidatePendingHydration,
  queueSceneNormalization,
  runSceneHydration,
  settleImportedScene,
} from './scene-hydration'
import { useInteractive } from './use-interactive'
import useLiveNodeOverrides, {
  registerOverrideFollowers,
  useDrawnOverrides,
} from './use-live-node-overrides'
import useLiveTransforms from './use-live-transforms'

/** Collection membership lives in `collection.nodeIds`; items alone mirror it in `collectionIds`. */
function mirrorItemMembership(
  nodes: Record<AnyNodeId, AnyNode>,
  collectionId: CollectionId,
  nodeIds: readonly AnyNodeId[],
  member: boolean,
): Record<AnyNodeId, AnyNode> {
  let next = nodes
  for (const nodeId of nodeIds) {
    const node = next[nodeId]
    if (node?.type !== 'item') continue
    const current = node.collectionIds ?? []
    if (current.includes(collectionId) === member) continue
    if (next === nodes) next = { ...nodes }
    next[nodeId] = {
      ...node,
      collectionIds: member
        ? [...current, collectionId]
        : current.filter((id) => id !== collectionId),
    }
  }
  return next
}

/** Canonical load preparation shared by synchronous hosts and the parse worker. */
export function prepareSceneSnapshot(
  nodes: Record<string, any>,
  rootNodeIds: AnyNodeId[],
  extra?: Partial<Omit<SceneSnapshot, 'nodes' | 'rootNodeIds'>>,
  storedGraph?: 'inspect',
): SceneSnapshot {
  const { scene } = normalizeScene(
    {
      ...extra,
      nodes,
      rootNodeIds,
    },
    { storedGraph },
  )
  return snapshotFromNormalized(scene, extra)
}

export async function prepareSceneSnapshotChunked(
  nodes: Record<string, any>,
  rootNodeIds: AnyNodeId[],
  extra?: Partial<Omit<SceneSnapshot, 'nodes' | 'rootNodeIds'>>,
  options: LoadTasks & { storedGraph?: 'repair' } = {},
): Promise<SceneSnapshot> {
  const result = await runLoadSteps(
    normalizeSceneSteps({ ...extra, nodes, rootNodeIds }, { storedGraph: options.storedGraph }),
    options,
  )
  return snapshotFromNormalized(result.scene, extra)
}

function snapshotFromNormalized(
  scene: ReturnType<typeof normalizeScene>['scene'],
  extra?: Partial<Omit<SceneSnapshot, 'nodes' | 'rootNodeIds'>>,
): SceneSnapshot {
  return {
    nodes: scene.nodes as Record<AnyNodeId, AnyNode>,
    rootNodeIds: scene.rootNodeIds as AnyNodeId[],
    collections: extra?.collections ?? {},
    materials: (scene.materials as SceneSnapshot['materials']) ?? {},
    installedPlugins: Array.from(new Set(extra?.installedPlugins ?? [])),
    hasExplicitPluginInstallState: extra?.hasExplicitPluginInstallState ?? false,
    ...(scene.familyVersions ? { familyVersions: scene.familyVersions } : {}),
    ...(scene.quarantine ? { quarantine: scene.quarantine } : {}),
  }
}

export type SceneState = SceneVersionFields & {
  // 1. The Data: A flat dictionary of all nodes
  nodes: Record<AnyNodeId, AnyNode>

  // 2. The Root: Which nodes are at the top level?
  rootNodeIds: AnyNodeId[]

  // 3. The "Dirty" Set: For the Wall/Physics systems
  dirtyNodes: Set<AnyNodeId>

  // Identifies a setScene hydration; later document writes invalidate it.
  hydrationToken: object | null
  hydrationId: object | null
  invalidateHydration: () => void

  // 4. Relational metadata — not nodes
  collections: Record<CollectionId, Collection>
  materials: Record<SceneMaterialId, SceneMaterial>
  installedPlugins: string[]
  hasExplicitPluginInstallState: boolean

  // 5. Read-only lock — when true all create/update/delete operations are no-ops
  readOnly: boolean
  setReadOnly: (readOnly: boolean) => void

  // Actions
  loadScene: () => void
  clearScene: () => void
  unloadScene: () => void
  setScene: (
    nodes: Record<AnyNodeId, AnyNode>,
    rootNodeIds: AnyNodeId[],
    extra?: SceneVersionFields & {
      collections?: Record<CollectionId, Collection>
      materials?: Record<SceneMaterialId, SceneMaterial>
      installedPlugins?: string[]
      hasExplicitPluginInstallState?: boolean
    },
    storedGraph?: 'inspect',
  ) => void
  setInstalledPlugins: (pluginIds: string[], options?: { explicit?: boolean }) => void

  markDirty: (id: AnyNodeId) => void
  clearDirty: (id: AnyNodeId) => void

  createNode: (node: AnyNode, parentId?: AnyNodeId, options?: DerivedWriteOptions) => void
  createNodes: (
    ops: { node: AnyNode; parentId?: AnyNodeId; collectionIds?: CollectionId[] }[],
    options?: DerivedWriteOptions,
  ) => void
  applyNodeChanges: (
    changes: {
      create?: { node: AnyNode; parentId?: AnyNodeId; collectionIds?: CollectionId[] }[]
      update?: { id: AnyNodeId; data: Partial<AnyNode> }[]
      delete?: AnyNodeId[]
    },
    options?: DerivedWriteOptions,
  ) => void

  updateNode: (id: AnyNodeId, data: Partial<AnyNode>, options?: DerivedWriteOptions) => void
  updateNodes: (
    updates: { id: AnyNodeId; data: Partial<AnyNode> }[],
    options?: DerivedWriteOptions,
  ) => void

  deleteNode: (id: AnyNodeId, options?: DerivedWriteOptions) => void
  deleteNodes: (ids: AnyNodeId[], options?: DerivedWriteOptions) => void

  /** Convert a reconciler-owned slab or ceiling into an authored one. */
  detachDerivedNode: (id: AnyNodeId, data?: Partial<AnyNode>) => void

  // Collection actions
  createCollection: (name: string, nodeIds?: AnyNodeId[]) => CollectionId
  deleteCollection: (id: CollectionId) => void
  updateCollection: (id: CollectionId, data: Partial<Omit<Collection, 'id'>>) => void
  addToCollection: (id: CollectionId, nodeIds: AnyNodeId[]) => void
  removeFromCollection: (id: CollectionId, nodeIds: AnyNodeId[]) => void

  // Scene material actions
  addSceneMaterial: (material: SceneMaterial) => void
  updateSceneMaterial: (id: SceneMaterialId, data: Partial<Omit<SceneMaterial, 'id'>>) => void
  removeSceneMaterial: (id: SceneMaterialId) => void
}

type UseSceneStore = DocumentSceneStore

type SceneDocumentParts = Pick<SceneState, 'nodes' | 'rootNodeIds' | 'collections'>

/**
 * `parts` without the subtrees of `draftIds`, and without the references to them (children,
 * procedural attachments, collections, roots). Returns `parts` itself when there is nothing to drop.
 */
function withoutDraftSubtrees(
  parts: SceneDocumentParts,
  draftIds: Iterable<AnyNodeId>,
): SceneDocumentParts {
  const { nodes, rootNodeIds, collections } = parts
  const transientNodeIds = new Set<AnyNodeId>([...draftIds].filter((id) => Boolean(nodes[id])))
  if (transientNodeIds.size === 0) return parts

  const pendingIds = [...transientNodeIds]
  while (pendingIds.length > 0) {
    const parentId = pendingIds.pop()
    if (!parentId) continue
    for (const childId of new Set([
      ...getNodeChildIds(nodes[parentId]!),
      ...queryNodes(nodes, { parentId }).map((node) => node.id),
    ])) {
      if (transientNodeIds.has(childId)) continue
      transientNodeIds.add(childId)
      pendingIds.push(childId)
    }
  }

  const documentNodes = editRecord(nodes)
  const parents = new Set<AnyNodeId>()
  for (const id of transientNodeIds) {
    const parentId = nodes[id]?.parentId
    if (parentId) parents.add(parentId as AnyNodeId)
    delete documentNodes[id]
  }
  for (const sourceNode of [
    ...[...parents].flatMap((id) => (nodes[id] ? [nodes[id]!] : [])),
    ...queryNodes(nodes, { type: 'procedural-item' }),
  ]) {
    if (transientNodeIds.has(sourceNode.id)) continue
    let node = sourceNode
    if (node.type === 'procedural-item') {
      const attachments = { ...node.attachments }
      let changed = false
      for (const id of transientNodeIds)
        if (id in attachments) {
          delete attachments[id]
          changed = true
        }
      if (changed) node = { ...node, attachments }
    }
    if ('children' in node && Array.isArray(node.children)) {
      const children = (node.children as AnyNodeId[]).filter((id) => !transientNodeIds.has(id))
      if (children.length !== node.children.length) node = { ...node, children } as AnyNode
    }
    if (node !== sourceNode) documentNodes[node.id] = node
  }

  const documentCollections = {} as Record<CollectionId, Collection>
  for (const [id, collection] of Object.entries(collections) as [CollectionId, Collection][]) {
    const nodeIds = collection.nodeIds.filter((nodeId) => !transientNodeIds.has(nodeId))
    if (collection.controlNodeId && transientNodeIds.has(collection.controlNodeId)) {
      const { controlNodeId: _controlNodeId, ...rest } = collection
      documentCollections[id] = { ...rest, nodeIds }
    } else {
      documentCollections[id] =
        nodeIds.length === collection.nodeIds.length ? collection : { ...collection, nodeIds }
    }
  }

  return {
    nodes: documentNodes,
    rootNodeIds: rootNodeIds.filter((id) => !transientNodeIds.has(id)),
    collections: documentCollections,
  }
}

function isFreshPlacementNode(node: AnyNode): boolean {
  const metadata = node.metadata
  return (
    !!metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).isNew === true
  )
}

/**
 * Fresh placement nodes are renderable drafts, not document history. Excluding their entire
 * subtree here protects both local undo and external commit subscribers. Carried drafts
 * (history-drafts.ts) are kept out the same way.
 */
function sceneHistorySnapshotFromState(
  state: Pick<
    SceneState,
    | 'nodes'
    | 'rootNodeIds'
    | 'collections'
    | 'materials'
    | 'installedPlugins'
    | 'hasExplicitPluginInstallState'
    | 'familyVersions'
    | 'quarantine'
  >,
  freshIds?: Iterable<AnyNodeId>,
): SceneSnapshot {
  const { nodes, materials, installedPlugins, hasExplicitPluginInstallState } = state
  const kept = withoutDraftSubtrees(state, [
    ...createdSceneHistoryDraftIds(),
    ...(freshIds
      ? [...freshIds].filter((id) => nodes[id] && isFreshPlacementNode(nodes[id]!))
      : Object.values(nodes)
          .filter(isFreshPlacementNode)
          .map((node) => node.id)),
  ])
  const documentNodes = withAdoptedDraftsAsOriginal(nodes, kept.nodes)
  return {
    nodes: documentNodes,
    rootNodeIds: kept.rootNodeIds,
    collections: kept.collections,
    materials: withoutDraftMaterials(materials, documentNodes),
    installedPlugins,
    hasExplicitPluginInstallState,
    familyVersions: state.familyVersions,
    quarantine: state.quarantine,
  }
}

/**
 * The current scene as every save writes it: without the drafts an interaction is carrying —
 * created carry drafts (history-drafts.ts) and the `drafts` the caller owns — and with adopted
 * carry drafts as they were before the carry. Never inferred from metadata: committed nodes can
 * still carry `metadata.isNew`, so only explicitly owned drafts are left out.
 */
export function getSceneDocument(drafts: Iterable<AnyNodeId> = []): SceneSnapshot {
  return sceneDocumentOf(useScene, drafts)
}

/** `getSceneDocument` for any scene store: its document as a save writes it. */
export function sceneDocumentOf(
  store: SceneStore,
  drafts: Iterable<AnyNodeId> = [],
): SceneSnapshot {
  const state = store.getState()
  return sceneEnvironmentOf(store).run(() => {
    const kept = withoutDraftSubtrees(state, [...createdSceneHistoryDraftIds(), ...drafts])
    const nodes = withAdoptedDraftsAsOriginal(state.nodes, kept.nodes)
    return {
      nodes: nodes === state.nodes ? nodes : { ...nodes },
      rootNodeIds: kept.rootNodeIds,
      collections: kept.collections,
      materials: withoutDraftMaterials(state.materials, nodes),
      installedPlugins: state.installedPlugins,
      hasExplicitPluginInstallState: state.hasExplicitPluginInstallState,
      familyVersions: state.familyVersions,
      quarantine: state.quarantine,
    }
  })
}

/**
 * A dirty mark is a promise that some system will rebuild the node and clear
 * the mark, so marks are only accepted for kinds with a dirty consumer: kinds
 * with `dirtyTracking: false` (and kinds of disabled plugins) have none, and
 * a mark for them would sit in the set for the whole session and defeat every
 * consumer's empty-set early exit. Ids without a node pass: tools mark nodes
 * they are about to create.
 */
function isDirtyTrackable(
  id: AnyNodeId,
  scene: Pick<SceneState, 'nodes' | 'installedPlugins'>,
): boolean {
  const node = scene.nodes[id]
  if (!node) return true
  if (node.type === 'element-type') return false
  if (!isNodeKindEnabled(node.type, scene.installedPlugins)) return false
  return nodeRegistry.forNode(node)?.dirtyTracking !== false
}

/**
 * `markDirty` always applied the consumer-kind guard, but many call sites add
 * to the raw set directly (that is how stuck `level` marks got in) — enforcing
 * it in `add` itself keeps them all honest.
 */
class GuardedDirtySet extends Set<AnyNodeId> {
  private readonly getScene: () => Pick<SceneState, 'nodes' | 'installedPlugins'>

  constructor(
    getScene: () => Pick<SceneState, 'nodes' | 'installedPlugins'>,
    from?: Iterable<AnyNodeId>,
  ) {
    super()
    this.getScene = getScene
    if (from) for (const id of from) this.add(id)
  }

  private readonly kinds = new Map<AnyNodeId, string>()
  private readonly pending = new Map<string, Set<AnyNodeId>>()

  override add(id: AnyNodeId): this {
    const scene = this.getScene()
    if (!isDirtyTrackable(id, scene)) {
      this.delete(id)
      return this
    }
    const type = scene.nodes[id]?.type ?? ''
    const old = this.kinds.get(id)
    if (old === type) return this
    if (old !== undefined) this.pending.get(old)?.delete(id)
    this.kinds.set(id, type)
    let ids = this.pending.get(type)
    if (!ids) {
      ids = new Set()
      this.pending.set(type, ids)
    }
    ids.add(id)
    super.add(id)
    for (const listener of dirtyListeners.get(this) ?? []) listener(id)
    return this
  }

  override delete(id: AnyNodeId) {
    const kind = this.kinds.get(id)
    if (kind !== undefined) this.pending.get(kind)?.delete(id)
    this.kinds.delete(id)
    return super.delete(id)
  }

  override clear() {
    this.pending.clear()
    this.kinds.clear()
    super.clear()
  }

  forKind(kind: string): ReadonlySet<AnyNodeId> {
    // Placement can mark before creation. Classify such marks on the next consumer read.
    for (const id of this.pending.get('') ?? []) if (this.getScene().nodes[id]) this.add(id)
    return this.pending.get(kind) ?? emptyDirtyIds
  }
}

/** Follow newly queued work across document replacement without polling the pending set. */
const dirtyListeners = new WeakMap<Set<AnyNodeId>, Set<(id: AnyNodeId) => void>>()
export function onSceneDirty(listener: (id: AnyNodeId) => void) {
  const attach = (dirty: Set<AnyNodeId>) => {
    let listeners = dirtyListeners.get(dirty)
    if (!listeners) {
      listeners = new Set()
      dirtyListeners.set(dirty, listeners)
    }
    listeners.add(listener)
  }
  attach(useScene.getState().dirtyNodes)
  const stop = useScene.subscribe((state, previous) => {
    if (state.dirtyNodes === previous.dirtyNodes) return
    dirtyListeners.get(previous.dirtyNodes)?.delete(listener)
    attach(state.dirtyNodes)
    for (const id of state.dirtyNodes) listener(id)
  })
  return () => {
    stop()
    dirtyListeners.get(useScene.getState().dirtyNodes)?.delete(listener)
  }
}

const emptyDirtyIds: ReadonlySet<AnyNodeId> = new Set()

/** Each legacy producer drains its own marks. Plain sets remain valid at compatibility boundaries. */
export function dirtyNodeIdsForKind(
  dirty: Set<AnyNodeId>,
  kind: string,
  nodes: Readonly<Record<string, AnyNode>>,
): ReadonlySet<AnyNodeId> {
  return dirty instanceof GuardedDirtySet
    ? dirty.forKind(kind)
    : new Set([...dirty].filter((id) => nodes[id]?.type === kind))
}

/** A scene store: the document state and its own undo history. */
export type SceneStore = UseSceneStore

export function createSceneStore(environment: SceneEnvironment): SceneStore {
  const store = createDocumentFacade(
    environment,
    (set, get, api) => sceneStoreConfig(() => store)(set, get, api),
    (snapshot, freshIds) =>
      sceneHistorySnapshotFromState(
        {
          ...snapshot,
          hasExplicitPluginInstallState: snapshot.hasExplicitPluginInstallState ?? false,
        },
        freshIds,
      ),
  )
  bindSceneEnvironment(store, environment)
  registerNodeUpdateReconciliation(store)
  return store
}

function sceneStoreConfig(storeOf: () => UseSceneStore): StateCreator<SceneState> {
  return (set, get) => ({
    // 1. Flat dictionary of all nodes
    nodes: {},

    // 2. Root node IDs
    rootNodeIds: [],

    // 3. Dirty set
    dirtyNodes: new GuardedDirtySet(get),

    hydrationToken: null,
    hydrationId: null,
    invalidateHydration: () => {
      invalidatePendingHydration()
      if (get().hydrationToken) set({ hydrationToken: null })
    },

    // 4. Collections
    collections: {} as Record<CollectionId, Collection>,
    materials: {} as Record<SceneMaterialId, SceneMaterial>,
    installedPlugins: [],
    hasExplicitPluginInstallState: false,

    // 5. Read-only lock
    readOnly: false,
    setReadOnly: (readOnly: boolean) => set({ readOnly }),

    unloadScene: () => {
      runSceneWriteGuards()
      invalidatePendingHydration()
      set({
        hydrationToken: null,
        hydrationId: null,
        nodes: {},
        rootNodeIds: [],
        dirtyNodes: new GuardedDirtySet(get),
        collections: {},
        materials: {},
        installedPlugins: [],
        hasExplicitPluginInstallState: false,
        familyVersions: familyVersionFields().familyVersions,
        quarantine: undefined,
      })
    },

    clearScene: () => {
      const installedPlugins = get().installedPlugins
      const hasExplicitPluginInstallState = get().hasExplicitPluginInstallState
      get().unloadScene()
      get().loadScene() // Default scene
      set({ installedPlugins, hasExplicitPluginInstallState })
    },

    setScene: (nodes, rootNodeIds, extra, storedGraph) => {
      runSceneWriteGuards()
      const prepared = prepareSceneSnapshot(nodes, rootNodeIds, extra, storedGraph)
      const { nodes: cleanedNodes, rootNodeIds: normalizedRootNodeIds, materials } = prepared

      // Publish the fully migrated scene as one load boundary; history starts empty.
      const hydrationId = {}
      runSceneHydration(
        () => {
          set({
            hydrationToken: null,
            hydrationId,
            familyVersions: prepared.familyVersions,
            quarantine: prepared.quarantine,
            nodes: cleanedNodes,
            rootNodeIds: normalizedRootNodeIds,
            dirtyNodes: new GuardedDirtySet(get),
            collections: extra?.collections ?? {},
            materials,
            installedPlugins: Array.from(new Set(extra?.installedPlugins ?? [])),
            hasExplicitPluginInstallState: extra?.hasExplicitPluginInstallState ?? false,
          })
          if (!get().readOnly && Object.values(get().nodes).some((node) => node.type === 'stair')) {
            queueSceneNormalization(() => {
              if (get().hydrationId !== hydrationId) return
              const { updates } = ensureSceneOpenings(get().nodes)
              if (!updates.length) return
              pauseSceneHistory(storeOf())
              try {
                get().updateNodes(updates)
              } finally {
                resumeSceneHistory(storeOf())
              }
            })
          }
          // Mark all nodes as dirty to trigger re-validation
          Object.values(get().nodes).forEach((node) => {
            get().markDirty(node.id)
          })
        },
        () => set({ hydrationToken: hydrationId }),
      )
    },

    setInstalledPlugins: (pluginIds, options) => {
      if (get().readOnly) return
      const nextInstalledPlugins = Array.from(new Set(pluginIds))
      const previousInstalledPlugins = get().installedPlugins
      // Guard against the *next* plugin list: the store still holds the old
      // one, and re-marks for newly enabled kinds must pass the guard.
      const dirtyNodes = new GuardedDirtySet(
        () => ({ nodes: get().nodes, installedPlugins: nextInstalledPlugins }),
        get().dirtyNodes,
      )
      for (const node of Object.values(get().nodes)) {
        if (!getNodePluginId(node.type)) continue
        if (!isNodeKindEnabled(node.type, nextInstalledPlugins)) {
          dirtyNodes.delete(node.id)
        } else if (!isNodeKindEnabled(node.type, previousInstalledPlugins)) {
          if (nodeRegistry.forNode(node)?.dirtyTracking !== false) dirtyNodes.add(node.id)
        }
      }
      set({
        installedPlugins: nextInstalledPlugins,
        hasExplicitPluginInstallState: options?.explicit ?? get().hasExplicitPluginInstallState,
        dirtyNodes,
      })
    },

    loadScene: () => {
      if (get().rootNodeIds.length > 0) {
        // Assign all nodes as dirty to force re-validation
        Object.values(get().nodes).forEach((node) => {
          get().markDirty(node.id)
        })
        return // Scene already loaded
      }

      // Create hierarchy: Site → Building → Level. Parent links must be
      // written explicitly — the schema defaults `parentId` to null, and the
      // scene authority rejects parent/child asymmetry that the renderer
      // happily traverses through `children`.
      const site = SiteNode.parse({})
      const building = BuildingNode.parse({
        parentId: site.id,
      })
      const level0 = LevelNode.parse({
        parentId: building.id,
        level: 0,
        children: [],
        height: DEFAULT_LEVEL_HEIGHT,
      })

      // Define all nodes flat
      const nodes: Record<AnyNodeId, AnyNode> = {
        [site.id]: { ...site, children: [building.id] },
        [building.id]: { ...building, children: [level0.id] },
        [level0.id]: level0,
      }

      // Site is the root
      const rootNodeIds = [site.id]

      set({ ...prepareSceneSnapshot(nodes, rootNodeIds), quarantine: undefined })
    },

    markDirty: (id) => {
      // Guarded here too, not just in GuardedDirtySet.add — tests (and any
      // setState caller) can swap in a plain Set.
      if (!isDirtyTrackable(id, get())) return
      const dirty = get().dirtyNodes
      const repeated = dirty.has(id)
      dirty.add(id)
      // Repeated marks signal an asynchronous producer settling. Plain sets are also supported.
      if (repeated || !(dirty instanceof GuardedDirtySet))
        for (const listener of dirtyListeners.get(dirty) ?? []) listener(id)
    },

    clearDirty: (id) => {
      get().dirtyNodes.delete(id)
    },

    createNodes: (ops, options) => nodeActions.createNodesAction(set, get, ops, options),
    createNode: (node, parentId, options) =>
      nodeActions.createNodesAction(set, get, [{ node, parentId }], options),
    applyNodeChanges: (changes, options) =>
      nodeActions.applyNodeChangesAction(set, get, changes, options),

    updateNodes: (updates, options) => nodeActions.updateNodesAction(set, get, updates, options),
    updateNode: (id, data, options) =>
      nodeActions.updateNodesAction(set, get, [{ id, data }], options),

    detachDerivedNode: (id, data) => nodeActions.detachDerivedNodeAction(set, get, id, data),

    // --- DELETE ---

    deleteNodes: (ids, options) => nodeActions.deleteNodesAction(set, get, ids, options),

    deleteNode: (id, options) => nodeActions.deleteNodesAction(set, get, [id], options),

    // --- COLLECTIONS ---

    createCollection: (name, nodeIds = []) => {
      if (get().readOnly) return '' as CollectionId
      const id = generateCollectionId()
      set((state) => ({
        collections: { ...state.collections, [id]: { id, name, nodeIds: [...nodeIds] } },
        nodes: mirrorItemMembership(state.nodes, id, nodeIds, true),
      }))
      return id
    },

    deleteCollection: (id) => {
      if (get().readOnly) return
      set((state) => {
        const col = state.collections[id]
        const nextCollections = { ...state.collections }
        delete nextCollections[id]
        return {
          collections: nextCollections,
          nodes: mirrorItemMembership(state.nodes, id, col?.nodeIds ?? [], false),
        }
      })
    },

    updateCollection: (id, data) => {
      if (get().readOnly) return
      set((state) => {
        const col = state.collections[id]
        if (!col) return state
        return { collections: { ...state.collections, [id]: { ...col, ...data } } }
      })
    },

    addToCollection: (id, nodeIds) => {
      if (get().readOnly) return
      set((state) => {
        const col = state.collections[id]
        const added = nodeIds.filter((nodeId) => !col?.nodeIds.includes(nodeId))
        if (!col || added.length === 0) return state
        return {
          collections: {
            ...state.collections,
            [id]: { ...col, nodeIds: [...col.nodeIds, ...added] },
          },
          nodes: mirrorItemMembership(state.nodes, id, added, true),
        }
      })
    },

    removeFromCollection: (id, nodeIds) => {
      if (get().readOnly) return
      set((state) => {
        const col = state.collections[id]
        const removed = nodeIds.filter((nodeId) => col?.nodeIds.includes(nodeId))
        if (!col || removed.length === 0) return state
        return {
          collections: {
            ...state.collections,
            [id]: { ...col, nodeIds: col.nodeIds.filter((nodeId) => !removed.includes(nodeId)) },
          },
          nodes: mirrorItemMembership(state.nodes, id, removed, false),
        }
      })
    },

    // --- SCENE MATERIALS ---

    addSceneMaterial: (material) => {
      if (get().readOnly) return
      set((state) => ({
        materials: { ...state.materials, [material.id]: material },
      }))
    },

    updateSceneMaterial: (id, data) => {
      if (get().readOnly) return
      set((state) => {
        const material = state.materials[id]
        if (!material) return state
        return { materials: { ...state.materials, [id]: { ...material, ...data } } }
      })
    },

    removeSceneMaterial: (id) => {
      if (get().readOnly) return
      set((state) => {
        const materials = { ...state.materials }
        delete materials[id]
        return { materials }
      })
    },
  })
}

const useScene: UseSceneStore = createSceneStore(liveSceneEnvironment)
registerOverrideFollowers(({ overrides, transforms }) => {
  const moved = { ...overrides }
  // One that climbs is as tall as what is over and under it where it goes.
  const { nodes } = useScene.document.retainedView()
  for (const [id, { position }] of Object.entries(transforms ?? {})) {
    const node = nodes[id as AnyNodeId]
    if (node && ownsVerticalExtent(node)) moved[id] = { ...moved[id], position }
  }
  const followers = useScene.document.previewIntentOverrides(moved, liveBaseElevation)
  for (const id of Object.keys(followers)) useScene.getState().markDirty(id as AnyNodeId)
  return followers
})

// Live state belongs to the hydration owner so even a lazy consumer cannot
// miss an override that was set and cleared before its first frame.
const invalidateForLiveState = () => {
  if (
    useLiveNodeOverrides.getState().overrides.size ||
    useLiveTransforms.getState().transforms.size
  ) {
    useScene.getState().invalidateHydration()
  }
}
useLiveNodeOverrides.subscribe(invalidateForLiveState)
useLiveTransforms.subscribe(invalidateForLiveState)
useScene.subscribe(invalidateForLiveState)

// Systems rebuild a node's geometry only when it is dirty, so a preview that
// drops its override without marking the node left it drawn at the preview
// (a cancelled wall move's floor still pushed out). Whoever clears an
// override, or one of its fields, the node rebuilds from the scene.
useDrawnOverrides.subscribe(function markClearedOverridesDirty(state, previous) {
  if (state.overrides === previous.overrides) return
  let scene: SceneState | null = null
  for (const [id, before] of previous.overrides) {
    const after = state.overrides.get(id)
    if (after === before) continue
    if (after) {
      let removed = false
      for (const key in before) {
        if (Object.hasOwn(before, key) && !Object.hasOwn(after, key)) {
          removed = true
          break
        }
      }
      if (!removed) continue
    }
    scene ??= useScene.getState()
    if (scene.nodes[id as AnyNodeId]) scene.markDirty(id as AnyNodeId)
  }
})

// What a thing was switched to is kept by its id, whoever draws it and however
// often it is drawn anew, for as long as the scene has it. Another scene knows nothing of it.
useScene.document.subscribe(({ base, revision, changedIds }) => {
  const { items, procedural, removeItem, removeProcedural } = useInteractive.getState()
  const loaded = base.epoch !== revision.epoch
  for (const [states, remove] of [
    [items, removeItem],
    [procedural, removeProcedural],
  ] as const)
    for (const id of (loaded ? Object.keys(states) : changedIds) as Iterable<AnyNodeId>)
      if (id in states && (loaded || !useScene.document.get(id))) remove(id)
})

export default useScene

let sceneReadOnlyLeaseCount = 0
let sceneReadOnlyLeaseBaseline = false

export function acquireSceneReadOnlyLease(): () => void {
  if (sceneReadOnlyLeaseCount === 0) {
    sceneReadOnlyLeaseBaseline = useScene.getState().readOnly
  }
  sceneReadOnlyLeaseCount += 1
  useScene.setState({ readOnly: true })

  let released = false
  return () => {
    if (released) return
    released = true
    sceneReadOnlyLeaseCount = Math.max(0, sceneReadOnlyLeaseCount - 1)
    if (sceneReadOnlyLeaseCount > 0) return
    useScene.setState({ readOnly: sceneReadOnlyLeaseBaseline })
    sceneReadOnlyLeaseBaseline = false
  }
}

export type SceneNodePatch = {
  /** Derived components excluded from authored history replay. */
  derived?: import('../intent/derived').DerivedParts
  /** The whole top this history step leaves, where it chose one. */
  top?: import('../intent/top-fact').TopFact
  id: AnyNodeId
  data: Partial<AnyNode> & { 'source.images'?: NonNullable<GeometryScriptSource['images']> }
  removeFields: string[]
}

export type SceneMaterialPatch = {
  id: SceneMaterialId
  material: SceneMaterial | null
}

export type ScenePatch = {
  materialChanges: SceneMaterialPatch[]
  nodeUpdates: SceneNodePatch[]
}

export type SceneNodeStructuralPatch = {
  /** The whole top of a node that history brings back. */
  top?: import('../intent/top-fact').TopFact
  node: AnyNode
  position: number
}

export type ScenePluginInstallPatch = {
  id: string
  installed: boolean
}

export type SceneCollectionPatch = {
  id: CollectionId
  collection: Collection | null
}

export type SceneOperationPatch = ScenePatch & {
  pluginInstallState?: { installedPlugins: string[]; explicit: boolean }
  collectionChanges?: SceneCollectionPatch[]
  nodeCreates: SceneNodeStructuralPatch[]
  nodeDeletes: SceneNodeStructuralPatch[]
  pluginChanges?: ScenePluginInstallPatch[]
}

function sceneOperationPatchLiveConflictIds(
  beforeState: SceneState,
  changes: SceneOperationPatch,
): Set<AnyNodeId> {
  const ids = new Set<AnyNodeId>()
  const addNodeAndParent = (node: AnyNode | undefined) => {
    if (!node) return
    ids.add(node.id)
    if (node.parentId) ids.add(node.parentId as AnyNodeId)
  }
  for (const { id, data } of changes.nodeUpdates) {
    ids.add(id)
    if (Object.hasOwn(data, 'parentId')) {
      const currentParentId = beforeState.nodes[id]?.parentId
      if (currentParentId) ids.add(currentParentId as AnyNodeId)
      if (typeof data.parentId === 'string') ids.add(data.parentId as AnyNodeId)
    }
  }
  for (const { node } of changes.nodeCreates) addNodeAndParent(node)
  for (const { node } of changes.nodeDeletes) addNodeAndParent(node)
  return ids
}

function sceneOperationPatchHasLiveConflict(
  beforeState: SceneState,
  changes: SceneOperationPatch,
): boolean {
  const overrides = useLiveNodeOverrides.getState()
  const transforms = useLiveTransforms.getState()
  for (const id of sceneOperationPatchLiveConflictIds(beforeState, changes)) {
    if (overrides.get(id) || transforms.get(id)) return true
  }
  return false
}

function areScenePatchValuesEqual(left: unknown, right: unknown): boolean {
  // Compensation crosses JSON, which serializes both signed zeros as 0.
  if (left === right) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => areScenePatchValuesEqual(value, right[index]))
    )
  }
  if (typeof left !== 'object' || typeof right !== 'object') return false
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  // Recorded compensation nodes have crossed JSON, which omits undefined properties.
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined)
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(
    (key) =>
      Object.hasOwn(rightRecord, key) &&
      areScenePatchValuesEqual(leftRecord[key], rightRecord[key]),
  )
}

function parseSceneOperationPatchNode(
  value: unknown,
  get: (id: string) => unknown,
  previous?: unknown,
): AnyNode | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  try {
    const parsed = parseStoredNode(record, get, { previous })
    if (parsed) return parsed as AnyNode
    const registered = nodeRegistry.get(String(record.type))?.schema.safeParse(value)
    return registered?.success ? (registered.data as AnyNode) : null
  } catch {
    return null
  }
}

function structuralSiblingIds(
  nodes: Record<AnyNodeId, AnyNode>,
  rootNodeIds: AnyNodeId[],
  parentId: AnyNodeId | null,
): AnyNodeId[] | null {
  if (!parentId) return rootNodeIds
  const parent = nodes[parentId]
  if (!(parent && 'children' in parent && Array.isArray(parent.children))) return null
  return parent.children.every((id) => typeof id === 'string')
    ? (parent.children as AnyNodeId[])
    : null
}

/**
 * The document a patch makes of `beforeState`, without a store, or null when the patch does not
 * apply to it (a delete of a node that changed, a create at a taken position, a node that fails
 * its schema). `applySceneOperationPatch` writes exactly this.
 */
export function nextSceneOperationState(
  beforeState: Pick<
    SceneState,
    'nodes' | 'rootNodeIds' | 'collections' | 'materials' | 'installedPlugins'
  >,
  changes: SceneOperationPatch,
  parseNode: typeof parseSceneOperationPatchNode = parseSceneOperationPatchNode,
  options: { repairs?: boolean } = {},
):
  | (Pick<SceneState, 'collections' | 'materials' | 'nodes' | 'rootNodeIds'> &
      Partial<Pick<SceneState, 'installedPlugins' | 'hasExplicitPluginInstallState'>>)
  | null {
  const createIds = new Set<AnyNodeId>()
  const deleteIds = new Set<AnyNodeId>()
  const updateIds = new Set<AnyNodeId>()
  const materialIds = new Set<SceneMaterialId>()
  const parsedCreates: SceneNodeStructuralPatch[] = []

  const incoming = new Map(changes.nodeCreates.map(({ node }) => [node.id, node]))
  for (const change of changes.nodeCreates) {
    const parsed = parseNode(change.node, (id) => incoming.get(id) ?? beforeState.nodes[id])
    if (
      !parsed ||
      parsed.id !== change.node.id ||
      createIds.has(parsed.id) ||
      (Object.hasOwn(beforeState.nodes, parsed.id) &&
        !changes.nodeDeletes.some((change) => change.node.id === parsed.id)) ||
      !Number.isSafeInteger(change.position) ||
      change.position < 0
    ) {
      return null
    }
    createIds.add(parsed.id)
    parsedCreates.push({ node: change.node, position: change.position })
  }
  for (const change of changes.nodeDeletes) {
    const id = change.node.id
    const current = beforeState.nodes[id]
    const parentId = (change.node.parentId as AnyNodeId | null | undefined) ?? null
    const siblings = structuralSiblingIds(beforeState.nodes, beforeState.rootNodeIds, parentId)
    if (
      !current ||
      deleteIds.has(id) ||
      !Number.isSafeInteger(change.position) ||
      change.position < 0 ||
      siblings?.[change.position] !== id ||
      !areScenePatchValuesEqual(
        withoutSceneNodeAnnotations(authoredProjection(current, (id) => beforeState.nodes[id])),
        withoutSceneNodeAnnotations(authoredProjection(change.node, (id) => beforeState.nodes[id])),
      )
    ) {
      return null
    }
    deleteIds.add(id)
  }

  let nextNodes = { ...beforeState.nodes }
  let nextRootNodeIds: AnyNodeId[]
  for (const id of deleteIds) delete nextNodes[id]
  for (const change of parsedCreates) nextNodes[change.node.id] = change.node
  for (const { id, data, removeFields } of changes.nodeUpdates) {
    const node = nextNodes[id]
    if (
      !node ||
      createIds.has(id) ||
      deleteIds.has(id) ||
      updateIds.has(id) ||
      ('id' in data && data.id !== node.id) ||
      ('type' in data && data.type !== node.type) ||
      ('object' in data && data.object !== node.object) ||
      removeFields.some(
        (field) =>
          field === 'id' || field === 'object' || field === 'type' || Object.hasOwn(data, field),
      )
    ) {
      return null
    }
    updateIds.add(id)
    let previousRow = -1
    for (const field of Object.keys(data)) {
      if (!/^placements\.rows\.(0|[1-9]\d*)$/.test(field)) continue
      const index = Number(field.slice(16))
      if (index <= previousRow) return null
      previousRow = index
    }
    const candidate = writeSceneNodeFields(node as Record<string, unknown>, data, removeFields)
    if (!candidate) return null
    const validated = parseNode(candidate, (key) => nextNodes[key], node)
    if (
      !validated ||
      validated.id !== id ||
      validated.type !== node.type ||
      validated.object !== node.object
    ) {
      return null
    }
    nextNodes[id] = candidate as AnyNode
  }

  try {
    const final = planSceneOperationGraph(beforeState, nextNodes, {
      creates: parsedCreates,
      deletes: changes.nodeDeletes,
      updates: updateIds,
      repairs: options.repairs,
      childLists: new Set(
        changes.nodeUpdates
          .filter(({ data }) => Object.hasOwn(data, 'children'))
          .map(({ id }) => id),
      ),
    })
    nextNodes = final.nodes as typeof nextNodes
    nextRootNodeIds = final.rootNodeIds as AnyNodeId[]
  } catch {
    return null
  }

  const materials =
    changes.materialChanges.length > 0 ? { ...beforeState.materials } : beforeState.materials
  for (const { id, material } of changes.materialChanges) {
    if (
      materialIds.has(id) ||
      (material !== null && (material.id !== id || !SceneMaterial.safeParse(material).success))
    ) {
      return null
    }
    materialIds.add(id)
    if (material === null) delete materials[id]
    else materials[id] = material
  }

  const collectionChanges = changes.collectionChanges ?? []
  const collections =
    collectionChanges.length > 0 ? { ...beforeState.collections } : beforeState.collections
  const collectionIds = new Set<CollectionId>()
  for (const { id, collection } of collectionChanges) {
    if (collectionIds.has(id) || (collection !== null && collection.id !== id)) return null
    collectionIds.add(id)
    if (collection === null) delete collections[id]
    else collections[id] = collection
  }

  const pluginChanges = changes.pluginChanges ?? []
  if (changes.pluginInstallState) {
    return {
      collections,
      materials,
      nodes: nextNodes,
      rootNodeIds: nextRootNodeIds,
      installedPlugins: [...changes.pluginInstallState.installedPlugins],
      hasExplicitPluginInstallState: changes.pluginInstallState.explicit,
    }
  }
  if (pluginChanges.length === 0) {
    return { collections, materials, nodes: nextNodes, rootNodeIds: nextRootNodeIds }
  }
  const installedPlugins = new Set(beforeState.installedPlugins)
  const pluginIds = new Set<string>()
  for (const { id, installed } of pluginChanges) {
    if (!id || pluginIds.has(id)) return null
    pluginIds.add(id)
    if (installed) installedPlugins.add(id)
    else installedPlugins.delete(id)
  }
  return {
    collections,
    materials,
    nodes: nextNodes,
    rootNodeIds: nextRootNodeIds,
    installedPlugins: Array.from(installedPlugins),
    // A shared install list is a decision someone made, so hosts must not
    // re-add their default plugins on top of it.
    hasExplicitPluginInstallState: true,
  }
}

export type ApplySceneOperationPatchOptions = {
  /**
   * Record the change as one step this client can undo. Ignored changes stay outside local
   * history; replay changes only recorded fields. Refused (false) mid-interaction; retry
   * once it ends.
   */
  undoable?: boolean
  /** Local annotation commits use the same durable host journal as authored commits. */
  annotation?: boolean
}

export function applySceneOperationPatch(
  changes: SceneOperationPatch,
  options: ApplySceneOperationPatchOptions = {},
): boolean {
  runSceneWriteGuards(useScene)
  const beforeState = useScene.getState()
  if (
    changes.nodeUpdates.length === 0 &&
    changes.materialChanges.length === 0 &&
    changes.nodeCreates.length === 0 &&
    changes.nodeDeletes.length === 0 &&
    !changes.pluginChanges?.length &&
    !changes.collectionChanges?.length &&
    !changes.pluginInstallState
  ) {
    return false
  }
  if (
    options.undoable &&
    !(
      useScene.temporal.getState().isTracking &&
      getSceneHistoryPauseDepth() === 0 &&
      !hasSceneHistoryDrafts()
    )
  ) {
    return false
  }
  if (
    options.annotation &&
    (options.undoable ||
      beforeState.readOnly ||
      !useScene.temporal.getState().isTracking ||
      getSceneHistoryPauseDepth() > 0 ||
      hasSceneHistoryDrafts())
  )
    return false
  if (
    options.annotation &&
    (changes.nodeCreates.length ||
      changes.nodeDeletes.length ||
      changes.materialChanges.length ||
      changes.pluginChanges?.length ||
      changes.collectionChanges?.length ||
      changes.pluginInstallState ||
      changes.nodeUpdates.some(
        ({ data, removeFields }) =>
          removeFields.some((field) => field !== 'source.images') ||
          Object.keys(data).some((field) => field !== 'source.images'),
      ))
  )
    return false
  if (sceneOperationPatchHasLiveConflict(beforeState, changes)) return false
  const next = nextSceneOperationState(beforeState, changes)
  if (!next) return false

  const shouldScopeHistoryPause =
    useScene.temporal.getState().isTracking || getSceneHistoryPauseDepth() > 0
  runAsRemoteSceneChange(() =>
    useScene.transaction(
      () => {
        if (shouldScopeHistoryPause) pauseSceneHistory(useScene)
        try {
          // Preserve explicit annotation intent before the whole-source compatibility write,
          // which deliberately retains live images for ordinary authored edits.
          useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) => {
            for (const { id, data, removeFields } of changes.nodeUpdates) {
              const removesImages = removeFields.includes('source.images')
              if (!(removesImages || Object.hasOwn(data, 'source.images'))) continue
              tx.updateNode(
                id,
                {
                  ...('source' in data ? { source: data.source } : {}),
                  ...(Object.hasOwn(data, 'source.images')
                    ? { 'source.images': data['source.images'] }
                    : {}),
                } as Partial<AnyNode>,
                removesImages ? ['source.images'] : [],
              )
            }
          })
          useScene.setState(next)
        } finally {
          if (shouldScopeHistoryPause) resumeSceneHistory(useScene)
        }
      },
      {
        origin: options.annotation ? 'local' : 'host',
        history: options.undoable ? 'record' : 'ignore',
        publish: true,
      },
    ),
  )

  const current = useScene.getState()
  const touchedNodeIds = new Set<AnyNodeId>([
    ...changes.nodeUpdates.map(({ id }) => id),
    ...changes.nodeCreates.map(({ node }) => node.id),
    ...changes.nodeDeletes.map(({ node }) => node.id),
  ])
  for (const id of touchedNodeIds) {
    useLiveNodeOverrides.getState().clear(id)
    useLiveTransforms.getState().clear(id)
  }
  if (areSceneSnapshotsEqual(beforeState, current)) return false

  for (const id of touchedNodeIds) {
    if (current.nodes[id]) current.markDirty(id)
    else current.clearDirty(id)
    const beforeParentId = beforeState.nodes[id]?.parentId as AnyNodeId | null | undefined
    const currentParentId = current.nodes[id]?.parentId as AnyNodeId | null | undefined
    if (beforeParentId) current.markDirty(beforeParentId)
    if (currentParentId) current.markDirty(currentParentId)
  }
  if (changes.materialChanges.length > 0) {
    const materialRefs = new Set(changes.materialChanges.map(({ id }) => toSceneMaterialRef(id)))
    for (const node of Object.values(current.nodes)) {
      const slots = 'slots' in node ? node.slots : undefined
      if (!(slots && Object.values(slots).some((ref) => materialRefs.has(ref)))) continue
      current.markDirty(node.id)
      if (node.parentId) current.markDirty(node.parentId as AnyNodeId)
    }
  }
  if (changes.pluginChanges?.length || changes.pluginInstallState) {
    for (const node of Object.values(current.nodes)) {
      if (!getNodePluginId(node.type)) continue
      if (!isNodeKindEnabled(node.type, current.installedPlugins)) {
        current.clearDirty(node.id)
      } else if (!isNodeKindEnabled(node.type, beforeState.installedPlugins)) {
        current.markDirty(node.id)
      }
    }
  }
  for (const { node } of changes.nodeDeletes) current.clearDirty(node.id)

  return true
}

/**
 * Runs `run` on `store` as one undo step and one commit that carries everything it changed: its
 * own writes and the history-paused derived writes it settles after them (`reconcileDocument`),
 * which a commit captured when the first write landed would miss. Collaboration then receives the
 * derived construction, with its ids, in the same commit as the edit that caused it.
 */
export function runAsSettledSceneStep<T>(store: SceneStore, run: () => T): T {
  return store.transaction(run)
}

export function applyScenePatch(changes: ScenePatch): boolean {
  return applySceneOperationPatch({
    ...changes,
    nodeCreates: [],
    nodeDeletes: [],
  })
}

export type ApplySceneSnapshotOptions = {
  /** Use local for a user import that starts a new undo history and must still be saved. */
  origin: SceneCommitOrigin
  /** The snapshot's plugin list was chosen, not defaulted, so hosts keep it as is. */
  explicitPluginInstallState?: boolean
}

export function applySceneSnapshot(
  snapshot: SceneSnapshot,
  options: ApplySceneSnapshotOptions,
): boolean {
  runSceneWriteGuards(useScene)
  const beforeState = useScene.getState()
  if (options.origin === 'local' && beforeState.readOnly) {
    throw new Error('Cannot replace a read-only scene')
  }
  const before = sceneHistorySnapshotFromState(beforeState)
  const temporalState = useScene.temporal.getState()
  if (!temporalState.isTracking || getSceneHistoryPauseDepth() > 0 || hasSceneInteraction()) {
    throw new Error('Cannot replace the scene snapshot during an active interaction')
  }
  useScene.document.transient.clearAll()

  pauseSceneHistory(useScene)
  try {
    const replace = () =>
      useScene.getState().setScene(snapshot.nodes, snapshot.rootNodeIds, {
        collections: snapshot.collections,
        installedPlugins: snapshot.installedPlugins,
        hasExplicitPluginInstallState: options.explicitPluginInstallState,
        materials: snapshot.materials,
        familyVersions: snapshot.familyVersions,
        quarantine: snapshot.quarantine,
      })
    if (options.origin === 'local') settleImportedScene(replace)
    else runAsRemoteSceneChange(replace, options.origin)
    useScene.temporal.getState().clear()
  } finally {
    resumeSceneHistory(useScene)
  }

  const currentState = useScene.getState()
  if (areSceneSnapshotsEqual(beforeState, currentState)) return false
  const current = sceneHistorySnapshotFromState(currentState)
  if (!areSceneSnapshotsEqual(before, current))
    notifySceneCommit({ origin: options.origin, before, current })
  return true
}

/**
 * Runs one of a carry's own writes to its drafts (see history-drafts.ts) under a short pause,
 * and marks the adopted drafts' fields it changed as carry-owned.
 */
export function runSceneHistoryDraftWrite<T>(write: () => T): T {
  const before = useScene.document.retainedView().nodes
  return runBesideHistory(() => {
    try {
      return write()
    } finally {
      noteSceneHistoryDraftWrite(before, useScene.document.retainedView().nodes)
    }
  })
}

function runBesideHistory<T>(write: () => T): T {
  const wasRawPaused = !useScene.temporal.getState().isTracking && getSceneHistoryPauseDepth() === 0
  const pause = beginSceneHistoryPauseSession(useScene)
  try {
    return write()
  } finally {
    pause.end()
    // Legacy movers can co-mount with the overlay without owning a counted pause.
    if (wasRawPaused && getSceneHistoryPauseDepth() === 0) useScene.temporal.getState().pause()
  }
}

/** Updates that revert the fields a carry still holds on `ids` (see history-drafts.ts). */
export function sceneHistoryDraftRevertUpdates(
  ids: Iterable<AnyNodeId>,
): Array<{ id: AnyNodeId; data: Record<string, unknown> }> {
  return sceneHistoryDraftRevertUpdatesIn(useScene.document.retainedView().nodes, ids)
}

/** Registers a carried draft (see history-drafts.ts); returns the call that ends it. */
export function beginSceneHistoryDraft(id: AnyNodeId, original: AnyNode | null): () => void {
  return beginSceneHistoryDraftIn(id, original, useScene.document.retainedView().nodes)
}

export type CarriedSceneDraft = {
  /** What the write made, rooms and floors that came with it included. */
  readonly created: readonly AnyNodeId[]
  /** Takes all of it away again; what others wrote since stands. */
  revert: () => void
  /** Gives it back once it is put down or gone, less the materials nothing is made of. */
  end: () => void
}

const childrenOf = (node: AnyNode) => (node as { children?: AnyNodeId[] }).children
const withChildrenOf = (node: AnyNode, from: AnyNode): AnyNode =>
  'children' in node ? ({ ...node, children: childrenOf(from) } as AnyNode) : node

/**
 * Writes what an interaction is about to carry. The scene shows it, and from the write itself on
 * neither history, saves nor anybody listening for commits knows of it: not of the nodes, nor of
 * what they changed around them, nor of the materials they brought.
 */
export function carrySceneDraft(write: () => void): CarriedSceneDraft {
  const before = useScene.getState()
  const created: AnyNodeId[] = []
  const materials: SceneMaterialId[] = []
  // As the carry left them; a list of children only follows them.
  const changed = new Map<AnyNodeId, AnyNode>()
  const releases: (() => void)[] = []
  const mark: DraftWriter = (ids, after) => {
    const marked = { ...before.nodes, ...Object.fromEntries(changed) }
    const made = new Set<string | null>(created)
    const fresh: AnyNodeId[] = []
    for (const id of ids) {
      const node = after.nodes[id]
      const was = before.nodes[id]
      if (!node || node === was) continue
      if (!was) {
        if (made.has(id)) continue
        made.add(id)
        fresh.push(id)
        continue
      }
      if (!changed.has(id)) releases.push(beginSceneHistoryDraftIn(id, was, before.nodes))
      changed.set(id, withChildrenOf(node, was))
    }
    created.push(...fresh)
    for (const id of fresh)
      if (!made.has(after.nodes[id]!.parentId))
        releases.push(beginSceneHistoryDraftIn(id, null, after.nodes))
    const brought = (Object.keys(after.materials) as SceneMaterialId[]).filter(
      (id) => !(before.materials[id] || materials.includes(id)),
    )
    materials.push(...brought)
    releases.push(holdDraftMaterials(brought))
    noteSceneHistoryDraftWrite(marked, { ...before.nodes, ...Object.fromEntries(changed) })
  }
  try {
    runBesideHistory(() => runAsSceneDraftWrite(mark, write))
  } catch (error) {
    for (const release of releases) release()
    throw error
  }
  let over = false
  const end = () => {
    if (over) return
    over = true
    try {
      runBesideHistory(() => {
        const scene = useScene.getState()
        for (const id of materials)
          if (scene.materials[id] && !usesSceneMaterial(scene.nodes, id))
            scene.removeSceneMaterial(id)
      })
    } finally {
      for (const release of releases) release()
    }
  }
  return {
    created,
    end,
    revert: () => {
      if (over) return
      try {
        runBesideHistory(() => {
          const scene = useScene.getState()
          scene.deleteNodes(created.filter((id) => scene.nodes[id]))
          const update = sceneHistoryDraftRevertUpdates(changed.keys())
          if (update.length) scene.applyNodeChanges({ update })
        })
      } finally {
        end()
      }
    },
  }
}

export { settleSceneHistoryDrafts }

export function clearSceneHistory() {
  resetSceneHistoryPauseDepth()
  clearSceneHistoryDrafts()
  // Resetting the pause-depth counter without resuming would strand the
  // temporal store in `isTracking: false` if a pause window was active when
  // the scene was (re)loaded — every edit after the load would then be
  // invisible to undo. Resume unconditionally so the cleared history starts
  // tracking from the loaded baseline.
  useScene.temporal.getState().resume()
  useScene.temporal.getState().clear()
}
