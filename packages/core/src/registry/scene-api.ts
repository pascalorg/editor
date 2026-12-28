import { transformPoint } from '../procedural-items/spatial'
import { worldPoses } from '../procedural-items/world-pose'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { filterDerivedNodeWrites } from '../store/derived-node-guard'
import {
  activeSceneCommitNodeIds,
  pauseSceneHistory,
  resumeSceneHistory,
} from '../store/history-control'

import {
  type CloneNodesIntoOptions,
  collectSubtree,
  cloneNodesInto as runCloneNodesInto,
} from './subtree'
import type { SceneApi } from './types'

/**
 * Minimal store shape this module depends on.
 *
 * Decoupled from `useScene` directly so the production singleton and tests can
 * share one factory. The full store implements a superset.
 */
export type SceneStoreLike = {
  getState: () => {
    nodes: Record<AnyNodeId, AnyNode>
    installedPlugins?: string[]
    rootNodeIds: AnyNodeId[]
    dirtyNodes: Set<AnyNodeId>
    createNode: (node: AnyNode, parentId?: AnyNodeId) => void
    createNodes?: (ops: { node: AnyNode; parentId?: AnyNodeId }[]) => void
    applyNodeChanges?: (changes: {
      create?: { node: AnyNode; parentId?: AnyNodeId }[]
      update?: { id: AnyNodeId; data: Partial<AnyNode> }[]
      delete?: AnyNodeId[]
    }) => void
    updateNode: (id: AnyNodeId, data: Partial<AnyNode>) => void
    deleteNode: (id: AnyNodeId) => void
    markDirty: (id: AnyNodeId) => void
  }
  subscribe?: (
    listener: (
      state: { nodes: Record<AnyNodeId, AnyNode> },
      previous: { nodes: Record<AnyNodeId, AnyNode> },
    ) => void,
  ) => () => void
  temporal: {
    getState: () => { pause: () => void; resume: () => void }
  }
}

/**
 * The kernel host seam (frozen by A-02; `ai-surface-agnostic-scene-tools.md`
 * Phase 0.2). The object every surface — chat, public and hosted MCP, REST,
 * CLI, bench — hands the one tool kernel. It wraps this module's store seam
 * instead of adding a second one; the program library's `Host` and MCP's
 * `SceneOperations` become implementations. Optional capabilities (catalog,
 * sampling, persistence receipts) join additively, and a missing one is a
 * typed refusal, never an implicit cloud fallback. Nothing implements it yet.
 */
export type SceneToolHost = {
  store: SceneStoreLike
  getActiveLevelId: () => AnyNodeId | null
  /** A host without a selection answers an empty list. */
  getSelection?: () => readonly AnyNodeId[]
  /**
   * Runs `fn` as one logical transaction: validated against the proposed
   * final graph, committed once and undone as one step (R2, R8).
   */
  transact?: <T>(label: string, fn: (scene: SceneApi) => T) => T
}

/**
 * Creates a {@link SceneApi} backed by a store.
 *
 * Snapshot semantics:
 * - `pauseHistory()` starts a copy-on-write window. The first time `update`,
 *   `upsert`, or `delete` touches a node id, the pre-change value is captured.
 * - `restore(id)` and `restoreAll()` apply the captured value back. Either is
 *   safe to call only while a pause window is active.
 * - `resumeHistory()` drops the snapshot.
 *
 * Snapshots are lazy and bounded by the number of nodes touched during the
 * pause window — never an upfront clone of the entire scene.
 */
export function createSceneApi(store: SceneStoreLike): SceneApi {
  let snapshot: Map<AnyNodeId, AnyNode | null> | null = null

  function captureIfNeeded(id: AnyNodeId): void {
    if (!snapshot || snapshot.has(id)) return
    const existing = store.getState().nodes[id]
    snapshot.set(id, existing ?? null)
  }

  return {
    get<N extends AnyNode = AnyNode>(id: AnyNodeId): N | undefined {
      return store.getState().nodes[id] as N | undefined
    },

    nodes() {
      return store.getState().nodes
    },

    installedPlugins() {
      return store.getState().installedPlugins
    },

    worldPoint(frameId, [x, y, z]) {
      const frame = frameId
        ? worldPoses(store.getState().nodes, { explicitParents: true }).pose(frameId)
        : null
      return frame ? transformPoint(frame, [x, y, z]) : [x, y, z]
    },

    update(id, patch) {
      const [update] = filterDerivedNodeWrites(store.getState().nodes, {
        update: [{ id, data: patch }],
      }).update
      if (!update) return
      captureIfNeeded(id)
      store.getState().updateNode(id, update.data)
    },

    upsert(node, parentId) {
      if (node.type === 'element-type' && parentId != null)
        throw new Error('Element types cannot be parented')
      if (store.getState().nodes[node.id]) {
        this.update(
          node.id,
          parentId === undefined || node.type === 'element-type' ? node : { ...node, parentId },
        )
        return node.id
      }
      const [create] = filterDerivedNodeWrites(store.getState().nodes, {
        create: [{ node, parentId }],
      }).create
      if (!create) return node.id
      captureIfNeeded(node.id)
      store.getState().createNode(create.node, create.parentId)
      return node.id
    },

    createMany(ops) {
      ops = filterDerivedNodeWrites(store.getState().nodes, { create: ops }).create
      if (!ops.length) return
      for (const op of ops) captureIfNeeded(op.node.id)
      const batch = store.getState().createNodes
      if (batch) batch(ops)
      else for (const op of ops) this.upsert(op.node, op.parentId)
    },

    applyChanges(changes) {
      changes = filterDerivedNodeWrites(store.getState().nodes, changes)
      if (!changes.create?.length && !changes.update?.length && !changes.delete?.length) return
      for (const op of changes.create ?? []) captureIfNeeded(op.node.id)
      for (const op of changes.update ?? []) captureIfNeeded(op.id)
      for (const id of changes.delete ?? []) captureIfNeeded(id)
      const batch = store.getState().applyNodeChanges
      if (batch) {
        batch(changes)
        return
      }
      for (const op of changes.create ?? []) this.upsert(op.node, op.parentId)
      for (const op of changes.update ?? []) this.update(op.id, op.data)
      for (const id of changes.delete ?? []) this.delete(id)
    },

    subscribeNodes(listener) {
      return (
        store.subscribe?.((state, previous) => {
          if (state.nodes === previous.nodes) return
          const scopedIds = activeSceneCommitNodeIds()
          const changedIds = new Set<AnyNodeId>(scopedIds)
          if (!scopedIds) {
            for (const id of Object.keys(state.nodes) as AnyNodeId[]) {
              if (state.nodes[id] !== previous.nodes[id]) changedIds.add(id)
            }
            for (const id of Object.keys(previous.nodes) as AnyNodeId[]) {
              if (!(id in state.nodes)) changedIds.add(id)
            }
          }
          listener(state.nodes, previous.nodes, changedIds)
        }) ?? (() => {})
      )
    },

    delete(id) {
      captureIfNeeded(id)
      store.getState().deleteNode(id)
    },

    restore(id) {
      if (!snapshot) return
      const original = snapshot.get(id)
      if (original === undefined) return
      const current = store.getState().nodes[id]
      if (original === null) {
        if (current) store.getState().deleteNode(id)
      } else if (!current) {
        this.upsert(original)
      } else {
        this.update(id, original)
      }
    },

    restoreAll() {
      if (!snapshot) return
      for (const id of snapshot.keys()) {
        this.restore(id)
      }
    },

    markDirty(id) {
      store.getState().markDirty(id)
    },

    pauseHistory() {
      pauseSceneHistory(store)
      if (!snapshot) snapshot = new Map()
    },

    resumeHistory() {
      resumeSceneHistory(store)
      snapshot = null
    },

    getSubtree(rootId) {
      return collectSubtree(store.getState().nodes, rootId)
    },

    cloneNodesInto(nodes, opts: CloneNodesIntoOptions) {
      const { rootId, nodes: cloned } = runCloneNodesInto(
        nodes,
        opts,
        (id) => store.getState().nodes[id],
      )
      const root = cloned[0]
      if (!root) return null
      this.createMany!(cloned.map((node) => ({ node })))
      return rootId
    },
  }
}
