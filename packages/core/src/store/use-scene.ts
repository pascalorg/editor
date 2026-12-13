'use client'

import type { StateCreator } from 'zustand'
import { familyVersionFields } from '../ingress/family-versions'
import { getNodeChildIds } from '../ingress/legacy-scene'
import {
  normalizeScene,
  normalizeSceneSteps,
  type SceneVersionFields,
} from '../ingress/normalize-scene'
import { authoredProjection } from '../intent/derived'
import { toSceneMaterialRef } from '../material-library'
import { getNodePluginId, isNodeKindEnabled, nodeRegistry } from '../registry/registry'
import { validateElementGraphChanges } from '../registry/validate-relations'
import { queryNodes } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import { BuildingNode, type GeometryScriptSource } from '../schema'
import type { Collection, CollectionId } from '../schema/collections'
import { generateCollectionId } from '../schema/collections'
import { LevelNode } from '../schema/nodes/level'
import { SiteNode } from '../schema/nodes/site'
import { SceneMaterial, type SceneMaterialId } from '../schema/scene-material'
import { type AnyNode, type AnyNodeId, AnyNode as AnyNodeSchema } from '../schema/types'
import { DEFAULT_LEVEL_HEIGHT } from '../services/level-height'
import { registerNodeUpdateReconciliation } from '../systems/node-update-reconciliation'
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
  hasSceneHistoryDrafts,
  noteSceneHistoryDraftWrite,
  sceneHistoryDraftRevertUpdates as sceneHistoryDraftRevertUpdatesIn,
  settleSceneHistoryDrafts,
  withAdoptedDraftsAsOriginal,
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
} from './scene-hydration'
import useLiveNodeOverrides from './use-live-node-overrides'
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
): SceneSnapshot {
  const { scene } = normalizeScene({
    ...extra,
    nodes,
    rootNodeIds,
  })
  return snapshotFromNormalized(scene, extra)
}

export async function prepareSceneSnapshotChunked(
  nodes: Record<string, any>,
  rootNodeIds: AnyNodeId[],
  extra?: Partial<Omit<SceneSnapshot, 'nodes' | 'rootNodeIds'>>,
  options: { onTask?: (milliseconds: number) => void; signal?: AbortSignal } = {},
): Promise<SceneSnapshot> {
  const steps = normalizeSceneSteps({ ...extra, nodes, rootNodeIds })
  let started = performance.now()
  let step = steps.next()
  while (!step.done) {
    options.signal?.throwIfAborted()
    if (performance.now() - started >= 8) {
      options.onTask?.(performance.now() - started)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      started = performance.now()
    }
    step = steps.next()
  }
  options.onTask?.(performance.now() - started)
  return snapshotFromNormalized(step.value.scene, extra)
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
  return {
    nodes: withAdoptedDraftsAsOriginal(nodes, kept.nodes),
    rootNodeIds: kept.rootNodeIds,
    collections: kept.collections,
    materials,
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
      materials: state.materials,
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
  return nodeRegistry.get(node.type)?.dirtyTracking !== false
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

  override add(id: AnyNodeId): this {
    if (!isDirtyTrackable(id, this.getScene())) return this
    return super.add(id)
  }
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

    setScene: (nodes, rootNodeIds, extra) => {
      runSceneWriteGuards()
      const prepared = prepareSceneSnapshot(nodes, rootNodeIds, extra)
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
          if (nodeRegistry.get(node.type)?.dirtyTracking !== false) dirtyNodes.add(node.id)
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
      get().dirtyNodes.add(id)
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
useLiveNodeOverrides.subscribe(function markClearedOverridesDirty(state, previous) {
  if (state.overrides === previous.overrides) return
  let scene: SceneState | null = null
  for (const [id, before] of previous.overrides) {
    const after = state.overrides.get(id)
    if (after === before || (after && Object.keys(before).every((key) => key in after))) continue
    scene ??= useScene.getState()
    if (scene.nodes[id as AnyNodeId]) scene.markDirty(id as AnyNodeId)
  }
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

function parseSceneOperationPatchNode(value: unknown): AnyNode | null {
  const builtin = AnyNodeSchema.safeParse(value)
  if (builtin.success) return builtin.data
  if (!(value && typeof value === 'object' && !Array.isArray(value))) return null
  const type = (value as { type?: unknown }).type
  if (typeof type !== 'string') return null
  const registered = nodeRegistry.get(type)?.schema.safeParse(value)
  return registered?.success ? (registered.data as AnyNode) : null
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

function insertSceneStructuralPlacements(
  base: AnyNodeId[],
  placements: readonly SceneNodeStructuralPatch[],
): AnyNodeId[] | null {
  if (placements.length === 0) return base
  const result = new Array<AnyNodeId | undefined>(base.length + placements.length)
  for (const change of placements) {
    if (
      !Number.isSafeInteger(change.position) ||
      change.position < 0 ||
      change.position >= result.length ||
      result[change.position] !== undefined
    ) {
      return null
    }
    result[change.position] = change.node.id
  }
  let baseIndex = 0
  for (let index = 0; index < result.length; index += 1) {
    if (result[index] !== undefined) continue
    result[index] = base[baseIndex]
    baseIndex += 1
  }
  return result as AnyNodeId[]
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
):
  | (Pick<SceneState, 'collections' | 'materials' | 'nodes' | 'rootNodeIds'> &
      Partial<Pick<SceneState, 'installedPlugins' | 'hasExplicitPluginInstallState'>>)
  | null {
  const createIds = new Set<AnyNodeId>()
  const deleteIds = new Set<AnyNodeId>()
  const updateIds = new Set<AnyNodeId>()
  const materialIds = new Set<SceneMaterialId>()
  const parsedCreates: SceneNodeStructuralPatch[] = []

  for (const change of changes.nodeCreates) {
    const parsed = parseSceneOperationPatchNode(change.node)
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

  const nextNodes = { ...beforeState.nodes }
  let nextRootNodeIds =
    deleteIds.size > 0
      ? beforeState.rootNodeIds.filter((id) => !deleteIds.has(id))
      : beforeState.rootNodeIds
  const changedParentIds = new Set<AnyNodeId>()
  for (const change of changes.nodeDeletes) {
    const parentId = (change.node.parentId as AnyNodeId | null | undefined) ?? null
    if (parentId && !deleteIds.has(parentId)) changedParentIds.add(parentId)
    delete nextNodes[change.node.id]
  }
  for (const parentId of changedParentIds) {
    const parent = nextNodes[parentId]
    if (!(parent && 'children' in parent && Array.isArray(parent.children))) return null
    nextNodes[parentId] = {
      ...parent,
      children: (parent.children as AnyNodeId[]).filter((id) => !deleteIds.has(id)),
    } as AnyNode
  }

  for (const change of parsedCreates) nextNodes[change.node.id] = change.node
  const rootCreates: SceneNodeStructuralPatch[] = []
  const existingParentCreates = new Map<AnyNodeId, SceneNodeStructuralPatch[]>()
  for (const change of parsedCreates) {
    const parentId = (change.node.parentId as AnyNodeId | null | undefined) ?? null
    if (!parentId) {
      rootCreates.push(change)
      continue
    }
    const parent = nextNodes[parentId]
    if (!parent) return null
    if (createIds.has(parentId)) {
      if (
        !('children' in parent && Array.isArray(parent.children)) ||
        parent.children[change.position] !== change.node.id
      ) {
        return null
      }
      continue
    }
    const placements = existingParentCreates.get(parentId) ?? []
    placements.push(change)
    existingParentCreates.set(parentId, placements)
  }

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
    const validated = parseSceneOperationPatchNode(candidate)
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

  for (const id of updateIds) {
    const previousParent = beforeState.nodes[id]?.parentId as AnyNodeId | null | undefined
    const parentId = nextNodes[id]?.parentId as AnyNodeId | null | undefined
    if (previousParent === parentId) continue
    if (previousParent) {
      const parent = nextNodes[previousParent]
      if (parent && 'children' in parent && Array.isArray(parent.children))
        nextNodes[previousParent] = {
          ...parent,
          children: parent.children.filter((child) => child !== id),
        } as AnyNode
    } else nextRootNodeIds = nextRootNodeIds.filter((child) => child !== id)
    if (parentId) {
      const parent = nextNodes[parentId]
      if (!(parent && 'children' in parent && Array.isArray(parent.children))) return null
      if (!parent.children.includes(id as never))
        nextNodes[parentId] = { ...parent, children: [...parent.children, id] } as AnyNode
    } else if (!nextRootNodeIds.includes(id)) nextRootNodeIds = [...nextRootNodeIds, id]
  }
  const insertedRoots = insertSceneStructuralPlacements(nextRootNodeIds, rootCreates)
  if (!insertedRoots) return null
  nextRootNodeIds = insertedRoots
  for (const [parentId, placements] of existingParentCreates) {
    const parent = nextNodes[parentId]
    if (!(parent && 'children' in parent && Array.isArray(parent.children))) return null
    const children = insertSceneStructuralPlacements(parent.children as AnyNodeId[], placements)
    if (!children) return null
    nextNodes[parentId] = { ...parent, children } as AnyNode
  }

  for (const node of Object.values(nextNodes)) {
    if (
      node.parentId &&
      deleteIds.has(node.parentId as AnyNodeId) &&
      !createIds.has(node.parentId as AnyNodeId)
    )
      return null
  }
  for (const change of parsedCreates) {
    const parentId = (change.node.parentId as AnyNodeId | null | undefined) ?? null
    const siblings = structuralSiblingIds(nextNodes, nextRootNodeIds, parentId)
    if (siblings?.[change.position] !== change.node.id) return null
    if (!('children' in change.node && Array.isArray(change.node.children))) continue
    for (const childId of change.node.children as AnyNodeId[]) {
      if (nextNodes[childId]?.parentId !== change.node.id) return null
    }
  }

  try {
    validateElementGraphChanges(beforeState.nodes, nextNodes, [
      ...createIds,
      ...deleteIds,
      ...updateIds,
    ])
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

  const before = sceneHistorySnapshotFromState(beforeState)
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

  const currentState = useScene.getState()
  const current = sceneHistorySnapshotFromState(currentState)
  const touchedNodeIds = new Set<AnyNodeId>([
    ...changes.nodeUpdates.map(({ id }) => id),
    ...changes.nodeCreates.map(({ node }) => node.id),
    ...changes.nodeDeletes.map(({ node }) => node.id),
  ])
  for (const id of touchedNodeIds) {
    useLiveNodeOverrides.getState().clear(id)
    useLiveTransforms.getState().clear(id)
  }
  if (areSceneSnapshotsEqual(before, current)) return false

  for (const id of touchedNodeIds) {
    if (current.nodes[id]) currentState.markDirty(id)
    else currentState.clearDirty(id)
    const beforeParentId = before.nodes[id]?.parentId as AnyNodeId | null | undefined
    const currentParentId = current.nodes[id]?.parentId as AnyNodeId | null | undefined
    if (beforeParentId) currentState.markDirty(beforeParentId)
    if (currentParentId) currentState.markDirty(currentParentId)
  }
  if (changes.materialChanges.length > 0) {
    const materialRefs = new Set(changes.materialChanges.map(({ id }) => toSceneMaterialRef(id)))
    for (const node of Object.values(current.nodes)) {
      const slots = 'slots' in node ? node.slots : undefined
      if (!(slots && Object.values(slots).some((ref) => materialRefs.has(ref)))) continue
      currentState.markDirty(node.id)
      if (node.parentId) currentState.markDirty(node.parentId as AnyNodeId)
    }
  }
  if (changes.pluginChanges?.length || changes.pluginInstallState) {
    for (const node of Object.values(current.nodes)) {
      if (!getNodePluginId(node.type)) continue
      if (!isNodeKindEnabled(node.type, currentState.installedPlugins)) {
        currentState.clearDirty(node.id)
      } else if (!isNodeKindEnabled(node.type, beforeState.installedPlugins)) {
        currentState.markDirty(node.id)
      }
    }
  }
  for (const { node } of changes.nodeDeletes) currentState.clearDirty(node.id)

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
  origin: Extract<SceneCommitOrigin, 'load' | 'host'>
  /** The snapshot's plugin list was chosen, not defaulted, so hosts keep it as is. */
  explicitPluginInstallState?: boolean
}

export function applySceneSnapshot(
  snapshot: SceneSnapshot,
  options: ApplySceneSnapshotOptions,
): boolean {
  runSceneWriteGuards(useScene)
  const before = sceneHistorySnapshotFromState(useScene.getState())
  const temporalState = useScene.temporal.getState()
  if (!temporalState.isTracking || getSceneHistoryPauseDepth() > 0 || hasSceneHistoryDrafts()) {
    throw new Error('Cannot replace the scene snapshot during an active interaction')
  }
  useScene.document.transient.clearAll()

  pauseSceneHistory(useScene)
  try {
    runAsRemoteSceneChange(() =>
      useScene.getState().setScene(snapshot.nodes, snapshot.rootNodeIds, {
        collections: snapshot.collections,
        installedPlugins: snapshot.installedPlugins,
        hasExplicitPluginInstallState: options.explicitPluginInstallState,
        materials: snapshot.materials,
        familyVersions: snapshot.familyVersions,
        quarantine: snapshot.quarantine,
      }),
    )
    useScene.temporal.getState().clear()
  } finally {
    resumeSceneHistory(useScene)
  }

  const current = sceneHistorySnapshotFromState(useScene.getState())
  if (areSceneSnapshotsEqual(before, current)) return false
  notifySceneCommit({ origin: options.origin, before, current })
  return true
}

/**
 * Runs one of a carry's own writes to its drafts (see history-drafts.ts) under a short pause,
 * and marks the adopted drafts' fields it changed as carry-owned.
 */
export function runSceneHistoryDraftWrite<T>(write: () => T): T {
  const before = useScene.document.retainedView().nodes
  const wasRawPaused = !useScene.temporal.getState().isTracking && getSceneHistoryPauseDepth() === 0
  const pause = beginSceneHistoryPauseSession(useScene)
  try {
    return write()
  } finally {
    noteSceneHistoryDraftWrite(before, useScene.document.retainedView().nodes)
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
