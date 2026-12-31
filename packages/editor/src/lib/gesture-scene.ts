import type { AnyNode, AnyNodeId, DocumentTx, GesturePreview, SceneApi } from '@pascal-app/core'
import { isTheirs, rebasePatch } from './gesture-changes'
import { nodePatchesPreview } from './node-patch-preview'
import { nodeWith, patchWith } from './node-with'

/** The old session API, staged in memory so its apply/restore dance cannot author previews. */
export function createGestureScene(scene: SceneApi) {
  // The scene the session began with: a value it only copied from there is not a change.
  const start = scene.nodes()
  const patches = new Map<AnyNodeId, Partial<AnyNode>>()
  const creates = new Map<AnyNodeId, AnyNode>()
  const deletes = new Set<AnyNodeId>()
  const clear = () => {
    patches.clear()
    creates.clear()
    deletes.clear()
  }
  const get = (id: AnyNodeId): AnyNode | undefined => {
    if (deletes.has(id)) return undefined
    const node = creates.get(id) ?? scene.get(id)
    const patch = patches.get(id)
    return node && patch ? nodeWith(node, patch) : node
  }
  /** The staged patches, each for its node as it stands; one someone else deleted stays deleted. */
  const updates = () =>
    [...patches].flatMap(([id, data]) => {
      const current = scene.get(id)
      if (!current) return creates.has(id) ? [{ id, data }] : []
      const patch = start[id] ? rebasePatch(start[id], data, current) : data
      return Object.keys(patch).length ? [{ id, data: patch }] : []
    })
  const api: SceneApi = {
    ...scene,
    get: get as SceneApi['get'],
    nodes: () =>
      new Proxy({} as ReturnType<SceneApi['nodes']>, {
        get: (_target, key) => (typeof key === 'string' ? get(key as AnyNodeId) : undefined),
        ownKeys: () =>
          [...new Set([...Object.keys(scene.nodes()), ...creates.keys()])].filter(
            (id) => !deletes.has(id as AnyNodeId),
          ),
        getOwnPropertyDescriptor: (_target, key) =>
          typeof key === 'string' && get(key as AnyNodeId)
            ? { enumerable: true, configurable: true }
            : undefined,
      }),
    update: (id, patch) => patches.set(id, patchWith(patches.get(id), patch)),
    upsert: (node, parentId) => {
      // The parent travels on the node: a create attaches under it and an update
      // with a new `parentId` reparents, in the commit transaction.
      const placed = parentId === undefined ? node : nodeWith(node, { parentId })
      if (scene.get(node.id)) {
        api.update(node.id, placed)
      } else {
        creates.set(node.id, placed)
      }
      return node.id
    },
    delete: (id) => {
      // A staged create that is deleted again never existed.
      if (!creates.delete(id)) deletes.add(id)
      patches.delete(id)
    },
    createMany: (ops) => {
      for (const op of ops) api.upsert(op.node, op.parentId)
    },
    applyChanges: (changes) => {
      for (const op of changes.create ?? []) api.upsert(op.node, op.parentId)
      for (const op of changes.update ?? []) api.update(op.id, op.data)
      for (const id of changes.delete ?? []) api.delete(id)
    },
    restore: (id) => {
      patches.delete(id)
      creates.delete(id)
      deletes.delete(id)
    },
    restoreAll: clear,
    pauseHistory: () => {},
    resumeHistory: () => {},
    markDirty: () => {},
  }
  return {
    api,
    clear,
    /** Whether it would write over what someone else made of this node. */
    isTheirs(id: AnyNodeId) {
      const [was, patch, now] = [start[id], patches.get(id), scene.get(id)]
      return !!was && !!patch && !!now && isTheirs(was, patch, now)
    },
    hasChanges: () => patches.size > 0 || creates.size > 0 || deletes.size > 0,
    preview: (): GesturePreview => ({
      ...nodePatchesPreview(updates(), scene.nodes()),
      draftNodes: [...creates.values()],
    }),
    commit(tx: DocumentTx) {
      tx.applyNodeChanges({
        create: [...creates.values()].map((node) => ({ node })),
        update: updates(),
        delete: [...deletes].filter((id) => scene.get(id)),
      })
    },
  }
}
