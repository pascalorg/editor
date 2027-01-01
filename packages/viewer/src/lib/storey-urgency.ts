import { useDrawnOverrides, useScene } from '@pascal-app/core'
import { canCompileNode } from './compiler-ownership'
import { liveTransformEdits } from './live-edits'
import { visualLod0Required } from './visual-lod'

let storeys = 0

/** Scopes the compiler callback to a whole storey being shown, hidden or masked. */
export function withStorey(present: () => void): void {
  storeys++
  try {
    present()
  } finally {
    storeys--
  }
}

/** Dirty nodes looked at. More than that is a load, or an edit of all there is. */
const MAX_DIRTY_CHECKS = 512

/** What the compiler rebuilds announces its own shadows, so its marks say nothing of a hand. */
function dirtyOutsideCompiler(): boolean {
  const { dirtyNodes } = useScene.getState()
  if (dirtyNodes.size > MAX_DIRTY_CHECKS) return true
  for (const id of dirtyNodes) {
    const node = useScene.document.transient.standing(id)
    if (!node || !canCompileNode(node)) return true
  }
  return false
}

/**
 * The compiler has one callback for storeys, previews and material overrides. Storeys follow the
 * view, so they can wait for it to rest. Previews and overrides are someone's hand, also when they
 * end: by then the live stores are already empty, so an empty store alone proves nothing. They
 * keep the urgency of their tag.
 */
export function storeyUrgency(): 'derived' | undefined {
  return storeys > 0 &&
    liveTransformEdits() === 0 &&
    useDrawnOverrides.getState().overrides.size === 0 &&
    !dirtyOutsideCompiler() &&
    !visualLod0Required()
    ? 'derived'
    : undefined
}
