import { holdPress, type SelectionAffordanceInteractionApi } from '@pascal-app/editor'
import type { MutableRefObject } from 'react'

type FinishModal = (commit: boolean) => void

export type BlockModalSessionOptions = {
  beginInputDrag: SelectionAffordanceInteractionApi['beginInputDrag']
  cancelRef: MutableRefObject<(() => void) | null>
  canCommit?: () => boolean
  cursor: string
  onFinish: (commit: boolean) => void
  onKeyDown: (event: KeyboardEvent, finish: FinishModal) => void
  onPointerMove: (event: PointerEvent) => void
}

/** An operation in hand without a button: it follows the pointer, and a click puts it down. */
export function beginBlockModalSession({
  beginInputDrag,
  cancelRef,
  canCommit,
  cursor,
  onFinish,
  onKeyDown,
  onPointerMove,
}: BlockModalSessionOptions): FinishModal {
  const restoreInputDragging = beginInputDrag()
  const previousCursor = document.body.style.cursor
  let finished = false

  function finish(commit: boolean) {
    if (finished || (commit && canCommit && !canCommit())) return
    finished = true
    held.end()
    cancelRef.current = null
    restoreInputDragging()
    document.body.style.cursor = previousCursor
    onFinish(commit)
  }

  const held = holdPress({
    press: null,
    onMove: onPointerMove,
    onKey: (event) => {
      onKeyDown(event, finish)
      return event.defaultPrevented
    },
    onRelease: () => {
      finish(true)
      if (!finished) return 'carry'
    },
    onCancel: () => finish(false),
  })
  document.body.style.cursor = cursor
  cancelRef.current = () => finish(false)
  return finish
}
