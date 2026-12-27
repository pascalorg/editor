import { nodeRegistry } from '../registry/registry'
import type { SceneStore } from '../store/use-scene'

/**
 * Kind repairs join the authored transaction, including direct gesture and headless writes.
 * Remote (`host`) commits already carry the author's repairs; re-deriving authored fields
 * from them locally would never be submitted and could leave this replica diverged.
 */
export function registerNodeUpdateReconciliation(store: SceneStore): void {
  const document = store.document
  document.registerSettler((commit, tx) => {
    if (commit.origin === 'host') return
    for (const { id } of commit.patch.nodeUpdates) {
      const node = tx.get(id)
      if (!node) continue
      const reconcile = nodeRegistry.forNode(node)?.reconcileUpdate
      if (typeof reconcile !== 'function') continue
      for (const update of reconcile(node, document.retainedView().nodes)) {
        tx.updateNode(update.id, update.data)
        store.getState().markDirty(update.id)
      }
    }
  })
}
