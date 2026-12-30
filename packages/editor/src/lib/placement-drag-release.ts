'use client'

import { emitter } from '@pascal-app/core'
import useEditor from '../store/use-editor'
import { getMovingNode } from '../store/use-interaction-scope'
import { VIEW_2D } from '../store/view-layout'
import { selectReleasedNode } from './carried-selection'
import { type HeldPress, holdPress, type PressSpec, viewOf } from './held-press'

type DragEnd = { place: (event: PointerEvent) => void; cancel: () => void }

/** A mover that says nothing of its own hears the release itself, and Escape as any tool does. */
const UNSAID: DragEnd = {
  place: () => {},
  cancel: () => {
    const node = getMovingNode()
    emitter.emit('tool:cancel')
    useEditor.getState().setMovingNode(null)
    selectReleasedNode(node)
  },
}

/** The press the node in hand was picked up with. */
let drag: {
  press: HeldPress
  movers: Map<symbol, DragEnd | undefined>
  /** The plan's movers, while they are there. */
  plan: Set<symbol>
  heldByMovers?: boolean
} | null = null

/** One press from picking a node up to putting it down, whichever mover comes to carry it. */
export function holdMovePress(
  spec: Pick<PressSpec, 'press' | 'onStart' | 'onClick' | 'onMove'>,
): HeldPress {
  let carries = !spec.onStart
  const movers = new Map<symbol, DragEnd | undefined>()
  const first = () => [...movers.values()].find(Boolean) ?? UNSAID
  const held = {
    movers,
    plan: new Set<symbol>(),
    press: holdPress({
      ...spec,
      overViews: true,
      onStart: spec.onStart && (() => (carries = spec.onStart!())),
      // Its mover has ended by itself.
      stale: () => carries && !getMovingNode(),
      onRelease: (event) => {
        // A grip can be released before any mover mounts. A mover listening by itself counts.
        if (!spec.onStart && !movers.size) useEditor.getState().setMovingNode(null)
        else if (!(held.plan.size && viewOf(event?.target) === VIEW_2D)) first().place(event!)
        // Not taken where it was let go, it stays in hand and a click puts it down.
        if (useEditor.getState().placementDragMode) useEditor.getState().setPlacementDragMode(false)
      },
      onCancel: (reason) => {
        if (carries && reason !== 'stale') first().cancel()
      },
    }),
  }
  // A press that takes no part leaves the one that has the scene.
  if (held.press.active || !drag?.press.active) drag = held
  return held.press
}

/**
 * Holds the press a move was picked up with from the start, whatever mover is still loading or
 * listens by itself. A move carried click by click is not held: nothing is listened for, and the
 * views' clicks place it.
 */
export function holdPlacementDrag(ends?: DragEnd): () => void {
  const { placementDragMode, placementDragPointer } = useEditor.getState()
  if (!placementDragMode) return () => {}
  if (!drag?.press.active) {
    holdMovePress({ press: placementDragPointer ?? {} })
    drag!.heldByMovers = true
  }
  const held = drag!
  const holder = Symbol('placement-drag')
  held.movers.set(holder, ends)
  return () => {
    // Whichever leaves last gives it back.
    if (held.movers.delete(holder) && held.heldByMovers && !held.movers.size) held.press.end()
  }
}

/** As `holdPlacementDrag`, for the plan's mover: what is let go over the plan is its to put down. */
export function holdPlanDrag(): () => void {
  const release = holdPlacementDrag()
  const plan = drag?.press.active ? drag.plan : null
  const mover = Symbol('plan-mover')
  plan?.add(mover)
  return () => {
    plan?.delete(mover)
    release()
  }
}

/** Tells the view under the pointer that it is there, for a mover that has heard nothing of it. */
export function moveTo(event: PointerEvent) {
  const { target, clientX, clientY, pointerId, pointerType, isPrimary, altKey } = event
  if (!target || target === window || typeof PointerEvent === 'undefined') return
  const at = { clientX, clientY, pointerId, pointerType, isPrimary, altKey }
  target.dispatchEvent(
    new PointerEvent('pointermove', {
      ...at,
      bubbles: true,
      button: -1,
      buttons: event.type === 'pointerup' ? 1 : event.buttons,
    }),
  )
}

/** How a move picked up by its press ends: put down by its release, or called off without one. */
export const onPlacementDragEnd = (
  place: (event: PointerEvent) => void,
  cancel: () => void,
): (() => void) => holdPlacementDrag({ place, cancel })

/** Whether a release puts down what is in hand: while it is dragged, only the drag's own. */
export const putsDown = (event: PointerEvent): boolean =>
  !useEditor.getState().placementDragMode || !!drag?.press.lets(event)

/** @deprecated Use `onPlacementDragEnd`, which also tells a mover that its press was called off. */
export function consumePlacementDragRelease(event: PointerEvent): boolean {
  if (!drag?.press.lets(event)) return false
  event.stopPropagation()
  event.preventDefault()
  return true
}
