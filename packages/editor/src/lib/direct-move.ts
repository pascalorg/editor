import type { AnyNode } from '@pascal-app/core'
import { getMovingNode } from '../store/use-interaction-scope'
import { createEditorApi } from './editor-api'
import type { HeldPress } from './held-press'
import { holdMovePress } from './placement-drag-release'
import type { PressEvent } from './press'

/**
 * A press on a node that picks it up once it travels, and is a click when it does not. From then
 * on the node's mover carries it by the same press.
 */
export function startDirectMove(
  node: AnyNode,
  press: PressEvent,
  {
    onEngage,
    onClick,
    followFrom,
  }: {
    onEngage?: () => void
    onClick?: (event?: PointerEvent) => void
    /** Where the mover hears its first move, for it mounts after the one that picked it up. */
    followFrom: () => EventTarget | null
  },
): HeldPress {
  const editor = createEditorApi(press)
  let followed = false
  return holdMovePress({
    press,
    onStart: () => {
      onEngage?.()
      editor.engageMoveDrag(node)
      return !!getMovingNode()
    },
    onClick,
    onMove: (event) => {
      if (followed) return
      followed = true
      requestAnimationFrame(() => {
        followFrom()?.dispatchEvent(new PointerEvent('pointermove', event))
      })
    },
  })
}
