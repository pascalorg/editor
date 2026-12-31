import { useScene } from '@pascal-app/core'
import { afterNextViewerFrame } from '../../../lib/frame-demand'
import { isLiveFrameHeld } from '../../../lib/live-frame-hold'

// A commit precedes the registry update. Even a synchronous replacement can
// have zero queued builds before its first render. Wait through that frame.
export function watchColliderEdits(pending: () => number, rebuild: () => void, exit: () => void) {
  let cancel: (() => void) | undefined
  let closed = false
  const stop = useScene.document.subscribe(({ revision }) => {
    cancel?.()
    let settled = false
    let blockedAt: number | undefined
    function afterFrame() {
      // A frame callback can already be in the flush list when undo arrives.
      if (closed || useScene.document.revision() !== revision) return
      const held = isLiveFrameHeld()
      const ready = !held && pending() === 0
      // An unresolved build must neither freeze the controls forever nor let
      // the walker through a placeholder. Leave the walk with the edit intact.
      if (held || ready) blockedAt = undefined
      else {
        blockedAt ??= performance.now()
        if (performance.now() - blockedAt > 12_000) {
          exit()
          return
        }
      }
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
    cancel?.()
  }
}
