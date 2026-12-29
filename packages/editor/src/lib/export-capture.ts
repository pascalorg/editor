import { emitter } from '@pascal-app/core'
import {
  acquireLod0Lock,
  settleCompiledFrames,
  snapLevelsToTruePositions,
} from '@pascal-app/viewer'

/** `take`, run at once when compiled geometry has settled and every model stands at full detail. */
export async function atFullDetail<T>(take: () => T, signal?: AbortSignal): Promise<T> {
  const release = await acquireLod0Lock(signal)
  // Given up on, it holds the viewport's detail no longer, however long the scene still takes.
  signal?.addEventListener('abort', release, { once: true })
  try {
    await settleCompiledFrames(signal)
    signal?.throwIfAborted()
    return take()
  } finally {
    signal?.removeEventListener('abort', release)
    release()
  }
}

/**
 * `take`, run on the building alone: also without what the editor draws on the scene layer
 * (selection handles, ceiling and site brackets), its walls whole and its levels at their true
 * heights. The person's view is back before the promise settles, so `take` must copy what it wants.
 */
export function captureBuilding<T>(take: () => T, signal?: AbortSignal): Promise<T> {
  return atFullDetail(() => {
    let restoreLevels: (() => void) | undefined
    try {
      emitter.emit('thumbnail:before-capture', undefined)
      restoreLevels = snapLevelsToTruePositions()
      return take()
    } finally {
      try {
        restoreLevels?.()
      } finally {
        emitter.emit('thumbnail:after-capture', undefined)
      }
    }
  }, signal)
}
