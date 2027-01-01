import { type AnyNodeId, type DocumentCommit, onSceneDirty, useScene } from '@pascal-app/core'
import { afterNextViewerFrame } from '../../../lib/frame-demand'
import { isLiveFrameHeld } from '../../../lib/live-frame-hold'

// A commit precedes the registry update. Even a synchronous replacement can
// have zero queued builds before its first render. Wait through that frame.
export function watchColliderEdits(
  pending: (existing: ReadonlySet<AnyNodeId>) => number,
  rebuild: () => void,
  exit: () => void,
  edit?: (commit: DocumentCommit) => void,
) {
  let cancel: (() => void) | undefined
  let closed = false
  // The walk may have started with dirty marks that no builder consumes.
  // Only exempt those original marks. A new mark, changed node, changed
  // host or epoch replacement must wait again. Compiler queues always count.
  const existing = new Set(useScene.getState().dirtyNodes)
  const unwatch = onSceneDirty((id) => existing.delete(id))
  const stop = useScene.document.subscribe((commit) => {
    edit?.(commit)
    const { base, revision, changedIds, patch } = commit
    if (base.epoch !== revision.epoch) existing.clear()
    for (const { parentId } of patch.orderChanges ?? []) {
      if (parentId) existing.delete(parentId)
    }
    for (const id of changedIds) {
      if (!existing.size) break
      existing.delete(id)
      const parent = useScene.document.get(id)?.parentId
      if (parent) existing.delete(parent as AnyNodeId)
    }
    cancel?.()
    let settled = false
    let blocked = 0
    let last = performance.now()
    function afterFrame() {
      // A frame callback can already be in the flush list when undo arrives.
      if (closed || useScene.document.revision() !== revision) return
      const held = isLiveFrameHeld()
      const ready = !held && pending(existing) === 0
      // An unresolved build must neither freeze the controls forever nor let
      // the walker through a placeholder. Leave the walk with the edit intact.
      const now = performance.now()
      if (held || ready) blocked = 0
      else {
        // Do not count time spent in a background tab.
        blocked += Math.min(100, now - last)
        if (blocked > 12_000) {
          exit()
          return
        }
      }
      last = now
      if (ready && settled) {
        cancel = undefined
        rebuild()
        return
      }
      settled = ready
      cancel = afterNextViewerFrame(afterFrame, 'walk-collision')
    }
    cancel = afterNextViewerFrame(afterFrame, 'walk-collision')
  })
  return () => {
    closed = true
    stop()
    unwatch()
    cancel?.()
  }
}
