import {
  type AnyNodeId,
  beginSceneHistoryPauseSession,
  type EditGesture,
  type GesturePreview,
  isApplyingRemoteSceneChange,
  isScenePreviewing,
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
import { sayChanged } from './say-changed'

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
  /** The stored node in hand: once someone else hangs it elsewhere, the gesture ends. */
  holds?: AnyNodeId
  /** Shows it anew once an edit took back what was shown; else the last input is previewed again. */
  refresh?: () => void
  /** With the reason when it was called off. */
  onEnd?: (cancelled?: GestureCancelReason) => void
}

const OWNER = 'edit-gesture:'
let nextOwner = 0

/** A stored node and what it hangs from, up to the root. */
function chainOf(id?: string | null, below = ''): string {
  const node = id && !below.includes(id) && useScene.document.get(id as AnyNodeId)
  return node ? chainOf(node.parentId, `${below}|${id}`) : below
}

/** One owner for cancellation, transient previews and an atomic authored commit. */
export type PreviewGesture<I> = Omit<EditGesture<I>, 'preview'> & {
  preview(input: I, snap: SnapResult | null): GesturePreview | (() => GesturePreview)
}

export function runGesture<I>(
  edit: PreviewGesture<I>,
  options: RunGestureOptions,
): RunningGesture<I> {
  const document = useScene.document
  const number = ++nextOwner
  const owner = `${OWNER}${number}`
  const { holds } = options
  let chain = chainOf(holds)
  let { epoch } = document.revision()
  let own = false
  let shown: GesturePreview = {}
  let frame: number | undefined
  let picture: (() => GesturePreview) | undefined
  const discard = () => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    picture = undefined
  }
  let published = false
  let last: { input: I; snap: SnapResult | null } | null = null
  let due = false
  let refreshing = false

  const isWithdrawn = () => handle.active && (due || (published && !document.transient.read(owner)))
  /** Whether a hand that came later shows one of the same nodes. */
  const isOvertaken = () => {
    const ids = Object.keys({ ...shown.overrides, ...shown.transforms })
    return [...document.transient.entries()].some(
      ([other, { overrides, transforms }]) =>
        !(other.startsWith(OWNER) && Number(other.slice(OWNER.length)) <= number) &&
        ids.some((id) => overrides?.[id] || transforms?.[id]),
    )
  }
  const publish = (preview: GesturePreview) => {
    const added = addedDrafts()
    shown = added ? { ...preview, added } : preview
    // What it told on the way may have ended it, loaded another scene or begun another hand.
    if (!handle.active || (refreshing && isOvertaken())) return
    published = Object.keys(shown).length > 0
    document.transient.publish(owner, shown, { transfer: true })
  }
  const show = (input: I, snap: SnapResult | null = null) => {
    if (!handle.active) return
    const again = isWithdrawn()
    due = false
    last = { input, snap }
    own = true
    try {
      const preview = edit.preview(input, snap)
      if (typeof preview === 'function') {
        picture = preview
        frame ??= requestAnimationFrame(() => {
          frame = undefined
          const paint = picture
          picture = undefined
          if (!handle.active || !paint) return
          try {
            publish(paint())
          } catch (error) {
            handle.cancel()
            throw error
          }
        })
      } else {
        discard()
        publish(preview)
      }
    } catch (error) {
      handle.cancel()
      if (!again) throw error
      // Someone else's edit left nothing to plan it from.
      console.warn('[gesture] refused', error)
      sayChanged()
    } finally {
      own = false
      chain = chainOf(holds)
    }
  }
  const refresh = () => {
    if (!due || !last || !handle.active) return
    due = false
    refreshing = true
    try {
      if (options.refresh) options.refresh()
      else show(last.input, last.snap)
    } finally {
      refreshing = false
    }
  }
  /** Another scene was loaded, or what is in hand hangs elsewhere in this one. */
  const isGone = () => {
    const now = document.revision().epoch
    // A peer snapshot also advances the epoch. A tool that can replan checks its own anchors.
    if (options.refresh && options.hovering?.() && isApplyingRemoteSceneChange('host')) epoch = now
    return isScenePreviewing() || now !== epoch || (!own && chainOf(holds) !== chain)
  }
  let stopListening = () => {}
  const release = (cancelled?: GestureCancelReason) => {
    discard()
    stopListening()
    due = false
    document.transient.clear(owner)
    options.onEnd?.(cancelled)
    if (cancelled === 'stale' && holds && document.get(holds)) sayChanged()
  }
  const handle = beginGesture({
    ...options,
    stale: () => isGone() || !!options.stale?.(),
    onCancel: (reason) => {
      try {
        edit.cancel()
      } finally {
        release(reason)
      }
    },
  })
  stopListening = document.subscribe(() => {
    // A picture belongs to the revision it was checked on. Keep the controller's proposal
    // for the acceptance check, even if there was no published transient to withdraw.
    if (due || !(picture || isWithdrawn())) return
    discard()
    // Many edits at once are planned from together.
    due = true
    queueMicrotask(refresh)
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
      return isWithdrawn()
    },
    overtaken: (id) => document.transient.placedByOther(owner, id),
    preview: show,
    commit() {
      refresh()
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
