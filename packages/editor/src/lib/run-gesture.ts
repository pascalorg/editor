import {
  beginSceneHistoryPauseSession,
  type EditGesture,
  type SnapResult,
  useScene,
} from '@pascal-app/core'
import { addedDrafts } from '../store/use-handle-readout'
import { newFields } from './gesture-changes'
import {
  beginGesture,
  type GestureCancelReason,
  type GestureHandle,
  type GestureSpec,
} from './gesture-lifecycle'

export type RunningGesture<I> = Omit<GestureHandle, 'finish'> & {
  preview(input: I, snap?: SnapResult | null): void
  commit(): void
  /** What was shown was taken back: someone else's edit went under it. */
  readonly withdrawn: boolean
  /** Whether another gesture has since placed this node elsewhere on the screen. */
  overtaken(id: string): boolean
}

export type RunGestureOptions = Omit<GestureSpec, 'onCancel'> & {
  /** Split views of the same edit share the existing history boundary. */
  gesture?: string
  /** With the reason when it was called off. */
  onEnd?: (cancelled?: GestureCancelReason) => void
}

let nextOwner = 0

/** One owner for cancellation, transient previews and an atomic authored commit. */
export function runGesture<I>(edit: EditGesture<I>, options: RunGestureOptions): RunningGesture<I> {
  const document = useScene.document
  const owner = `edit-gesture:${++nextOwner}`
  let published = false
  const release = (cancelled?: GestureCancelReason) => {
    document.transient.clear(owner)
    options.onEnd?.(cancelled)
  }
  const handle = beginGesture({
    ...options,
    onCancel: (reason) => {
      try {
        edit.cancel()
      } finally {
        release(reason)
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
    get withdrawn() {
      return handle.active && published && !document.transient.read(owner)
    },
    overtaken: (id) => document.transient.placedByOther(owner, id),
    preview(input, snap = null) {
      if (!handle.active) return
      try {
        const shown = edit.preview(input, snap)
        const added = addedDrafts()
        const preview = added ? { ...shown, added } : shown
        published = Object.keys(preview).length > 0
        document.transient.publish(owner, preview, { transfer: true })
      } catch (error) {
        handle.cancel()
        throw error
      }
    },
    commit() {
      handle.finish(() => {
        let history: ReturnType<typeof beginSceneHistoryPauseSession> | null = null
        try {
          // Previewing never pauses unrelated authored edits. Acquire the shared
          // boundary only for the synchronous commit, lifting any co-owner.
          history = beginSceneHistoryPauseSession(useScene, { gesture: options.gesture })
          history.commitStep(() =>
            useScene.transaction(() =>
              document.transact({ origin: 'local', history: 'record', label: options.kind }, (tx) =>
                edit.commit({
                  ...tx,
                  // What comes back to where it was is no edit, so it takes no undo step.
                  updateNode(id, data, removeFields) {
                    const node = tx.get(id)
                    tx.updateNode(id, node ? newFields(node, data) : data, removeFields)
                  },
                }),
              ),
            ),
          )
        } finally {
          try {
            history?.end()
          } finally {
            release()
          }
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
