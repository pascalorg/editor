import {
  beginSceneHistoryPauseSession,
  type EditGesture,
  type SnapResult,
  useScene,
} from '@pascal-app/core'
import { beginGesture, type GestureHandle, type GestureSpec } from './gesture-lifecycle'

export type RunningGesture<I> = Omit<GestureHandle, 'finish'> & {
  preview(input: I, snap?: SnapResult | null): void
  commit(): void
}

export type RunGestureOptions = Omit<GestureSpec, 'onCancel'> & {
  /** Split views of the same edit share the existing history boundary. */
  gesture?: string
  onEnd?: () => void
}

let nextOwner = 0

/** One owner for cancellation, transient previews and an atomic authored commit. */
export function runGesture<I>(edit: EditGesture<I>, options: RunGestureOptions): RunningGesture<I> {
  const document = useScene.document
  const owner = `edit-gesture:${++nextOwner}`
  const release = () => {
    document.transient.clear(owner)
    options.onEnd?.()
  }
  const handle = beginGesture({
    ...options,
    onCancel: () => {
      try {
        edit.cancel()
      } finally {
        release()
      }
    },
  })
  try {
    edit.begin({ document })
  } catch (error) {
    handle.cancel()
    throw error
  }
  return {
    ...handle,
    get active() {
      return handle.active
    },
    preview(input, snap = null) {
      if (!handle.active) return
      try {
        document.transient.publish(owner, edit.preview(input, snap), { transfer: true })
      } catch (error) {
        handle.cancel()
        throw error
      }
    },
    commit() {
      handle.finish(() => {
        // Previewing never pauses unrelated authored edits. Acquire the shared
        // boundary only for the synchronous commit, lifting any co-owner.
        const history = beginSceneHistoryPauseSession(useScene, { gesture: options.gesture })
        try {
          history.commitStep(() =>
            useScene.transaction(() =>
              document.transact({ origin: 'local', history: 'record', label: options.kind }, (tx) =>
                edit.commit(tx),
              ),
            ),
          )
        } finally {
          history.end()
          release()
        }
      })
    },
    end() {
      if (!handle.active) return
      try {
        handle.end()
      } finally {
        release()
      }
    },
  }
}
