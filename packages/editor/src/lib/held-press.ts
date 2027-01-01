import { acquireSceneInteraction, emitter, keyTurn, TUNING } from '@pascal-app/core'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import type { Ray } from 'three'
import { markToolCancelConsumed } from '../hooks/use-keyboard'
import useEditor from '../store/use-editor'
import { activeViewLayout, isViewVisible, VIEW_2D, VIEW_3D } from '../store/view-layout'
import {
  beginGesture,
  type GestureCancelReason,
  type GestureHandle,
  type GestureSpec,
} from './gesture-lifecycle'
import { isHistoryShortcut } from './history'
import { watchIdle } from './interaction-idle'
import { type Press, type PressEvent, pressOf } from './press'
import { type SpatialPointerId, spatialPointerInput } from './spatial-pointer-input'
import { swallowNextClick, swallowReleaseClick } from './swallow-click'

// The one owner of every press that does something for as long as it lasts: arrows, handles,
// groups, outlines, pulled walls, nodes carried by their body. Nothing else listens to the window
// for a drag.

/**
 * Says of each later event whether the press has become a drag by then. Once it has, it stays one,
 * wherever it comes back to.
 */
export function pressTravel(event: PressEvent) {
  const from = (event.nativeEvent ?? event) as Partial<PointerEvent>
  let travelled = false
  return ({ clientX, clientY }: Partial<PointerEvent> = {}) => {
    if (
      from.clientX !== undefined &&
      from.clientY !== undefined &&
      clientX !== undefined &&
      clientY !== undefined
    )
      travelled ||=
        Math.hypot(clientX - from.clientX, clientY - from.clientY) >= TUNING.press.dragPx
    else travelled = true
    return travelled
  }
}

/** What each button is called in `buttons`. */
const BUTTON_BIT = [1, 4, 2]
const holds = (button = 0, { buttons }: Partial<PointerEvent>) =>
  buttons === undefined || (buttons & BUTTON_BIT[button]!) !== 0

/** Whether it is on the page: outside it no view shows what it leads. A page that is not laid out has no outside. */
function withinReach({ clientX, clientY }: Partial<PointerEvent>): boolean {
  const { clientWidth: width, clientHeight: height } = globalThis.document?.documentElement ?? {}
  if (!width || !height || clientX === undefined || clientY === undefined) return true
  return clientX >= 0 && clientY >= 0 && clientX <= width && clientY <= height
}

/** The view an element belongs to; null for a panel's, undefined for what is in no page. */
export function viewOf(target: unknown): string | null | undefined {
  const { closest } = (target ?? {}) as Partial<Element>
  if (!closest) return undefined
  if (closest.call(target, '[data-pascal-floorplan-2d]')) return VIEW_2D
  return closest.call(target, 'canvas') ? VIEW_3D : null
}
/** A press on a panel or the toolbar puts down nothing of what is carried over the views. */
const overView = ({ target }: Event) => viewOf(target) !== null

const activeView = () => {
  const { panes, focus } = activeViewLayout(useEditor.getState())
  return panes[focus]
}

/**
 * Whether a release lands on a panel or the toolbar. A captured pointer names what captured it, so
 * the page is asked what lies under it. What the press began in is no panel, whoever draws it.
 */
function onPanel(event: PointerEvent, press: Press | null): boolean {
  const { clientX, clientY } = event
  const page = globalThis.document
  const under = page?.elementFromPoint?.(clientX, clientY) ?? event.target
  if (viewOf(under) !== null || under === page?.body || under === page?.documentElement)
    return false
  // Labels drawn over the scene sit beside its canvas.
  for (const canvas of page?.querySelectorAll?.('canvas') ?? [])
    if (canvas.parentElement?.contains(under as Node)) return false
  const from = press?.target as Partial<Element> | null | undefined
  const own = from?.closest?.('svg, canvas') ?? (from as Partial<Node> | null | undefined)
  return !own?.contains?.(under as Node)
}

/** R and T, pressed alone. */
export function turnKey(event: KeyboardEvent): 1 | -1 | null {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null
  return keyTurn(event.key) || null
}

const HEARD = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'lostpointercapture',
  'click',
  'dblclick',
  'contextmenu',
  'keydown',
  'keyup',
  'blur',
  'auxclick',
  'wheel',
  'gesturestart',
  'gesturechange',
] as const

export function watchPressEvents(types: readonly (typeof HEARD)[number][], hear: EventListener) {
  for (const type of types)
    window.addEventListener(type, hear, { capture: type !== 'blur', passive: false })
  return () => {
    for (const type of types) window.removeEventListener(type, hear, type !== 'blur')
  }
}

export type PressSpec = Partial<Omit<GestureSpec, 'onCancel' | 'drives'>> & {
  /** The event that started it; null for what a button or a key put in hand. */
  press: PressEvent | null
  /** A controller's pointer: it is followed by its ray and is no pointer of the page. */
  spatial?: { pointerId: SpatialPointerId; onMove: (ray: Ray) => void } | null
  /**
   * With it, the drag starts once the press has travelled; false gives it up. Let go before
   * that, the press was a click.
   */
  onStart?: () => boolean
  onClick?: (event?: PointerEvent) => void
  onMove?: (event: PointerEvent) => void
  /** Coalesce to the latest move. A view with its own draw loop can schedule it before drawing. */
  everyFrame?: boolean | ((show: () => void) => () => void)
  /**
   * Writes what was last shown, never something new. 'carry': it stays in hand without a button,
   * until a click puts it down.
   */
  onRelease: (event?: PointerEvent) => unknown
  onCancel: (reason: GestureCancelReason) => void
  /** Takes the drag's own keys before Escape and undo; true means it is dealt with. */
  onKey?: (event: KeyboardEvent) => boolean
  /** What a right press does to what is carried without a button, instead of calling it off. */
  onRightPress?: () => void
  /** Alt or Shift went down or up with the pointer at rest. */
  onModifiers?: () => void
  /** Whether a press here puts down what is carried without a button. */
  takes?: (event: PointerEvent) => boolean
  /**
   * The views go on telling what the pointer is on, for a drag that is led by that. They hear its
   * release first.
   */
  overViews?: boolean
}

export type HeldPress = {
  /** Until it is let go, called off or ended. */
  readonly active: boolean
  readonly alt: boolean
  readonly shift: boolean
  /** Starts the drag before it has travelled, as a key does. */
  start: () => boolean
  /** Whether this is the release that puts it down. */
  lets: (event: PointerEvent) => boolean
  /** Over, without a word to its host. Idempotent. */
  end: () => void
  /** Calls it off. Idempotent. */
  cancel: (reason?: GestureCancelReason) => void
}

/** What does nothing at all while a button is down. */
const ELSE_MEANWHILE = new Set([
  'wheel',
  'gesturestart',
  'gesturechange',
  'contextmenu',
  'auxclick',
])

/**
 * The event as it would be with no other button down. Tools led by the views take another button
 * for the camera's, and drop what they show.
 */
const alone = (event: PointerEvent, type: 'pointermove' | 'pointerup', buttons: number) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    isPrimary: event.isPrimary,
    button: type === 'pointerup' ? event.button : -1,
    buttons,
    clientX: event.clientX,
    clientY: event.clientY,
    altKey: event.altKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
  })

type Owner = {
  press: () => Press | null
  keepsOut: (other: PressEvent) => boolean
  /** The views are told nothing while it goes on (`inputDragging`): from its start, not before. */
  quiets: () => boolean
}
const owners = new Map<HeldPress, Owner>()

/** Whether a drag has taken this press on. */
export const isPressHeld = (event: PressEvent): boolean =>
  [...owners.values()].some(({ press }) => press()?.pointerId === pressOf(event).pointerId)

/**
 * Whether another pointer has the scene. A press has it from the moment it goes down, whether or not
 * it has moved yet; what begins anything before it holds its own press asks this first.
 */
export const isSceneTaken = (by: PressEvent): boolean =>
  [...owners.values()].some(({ keepsOut }) => keepsOut(by))

/** What a press gets while another has the scene. */
const NO_PART: HeldPress = {
  active: false,
  alt: false,
  shift: false,
  start: () => false,
  lets: () => false,
  end: () => {},
  cancel: () => {},
}

/**
 * One press: one pointer, under one tool, in one view. Only that pointer moves it or lets it go,
 * and any other reaches nothing until then. It ends once: let go, which commits (only within reach
 * where the views lead it), or called off by Escape, undo, another tool, mode or view, its host
 * going, the window losing focus, the pointer being taken away, a move with no button down, or a
 * minute without any input.
 *
 * What stays in hand without a button is moved by whatever hovers, and each click on it is a
 * press by the same rules: one that is lost is no click. Escape, undo, a right press, or another
 * tool or view take it out of hand.
 */
export function holdPress({
  press: from,
  spatial,
  onStart,
  onClick,
  onMove,
  everyFrame = false,
  onRelease,
  onCancel,
  onKey,
  onRightPress,
  onModifiers,
  takes = overView,
  overViews = false,
  ...context
}: PressSpec): HeldPress {
  if (from && isSceneTaken(from)) {
    if (!onStart) queueMicrotask(() => onCancel('cancel'))
    return NO_PART
  }
  let press = from && pressOf(from)
  let carried = !press
  let started = !onStart
  let stopHearing = () => {}
  let over = false
  let releasing = false
  /** The button is still down. */
  let down = !!press
  let alt = !!((from?.nativeEvent ?? from) as Partial<PointerEvent> | null)?.altKey
  let shift = !!((from?.nativeEvent ?? from) as Partial<PointerEvent> | null)?.shiftKey
  let letting: PointerEvent | null = null
  let pending: PointerEvent | null = null
  /** Where what is carried was last shown for. */
  let at: [number, number] | null = null
  let cancelFrame: (() => void) | null = null
  const travelled = from ? pressTravel(from) : () => true
  // The other pointers that went down meanwhile: their release and click are kept back with them.
  const kept = new Set<number>()

  const dragging = (on: boolean) => {
    if (overViews) return
    // One pointer can be under two presses: the handle it went down on, and what that picked up,
    // which the views lead. Only another that quiets them keeps them quiet: nobody else would
    // ever let them hear again.
    if (on || ![...owners.values()].some((other) => other.quiets() && other.press()))
      useViewer.getState().setInputDragging(on)
  }
  const dropFrame = () => {
    cancelFrame?.()
    cancelFrame = null
    pending = null
  }
  const watch = (): GestureHandle =>
    beginGesture({
      kind: 'press',
      drives: !context.kind,
      keepSelection: !context.kind,
      // A press on a panel is for the view being worked in.
      view: press ? (press.pane ?? viewOf(press.target) ?? activeView()) : undefined,
      ...context,
      onCancel: (reason) => {
        if (reason === 'blur') down = false
        end()
        onCancel(reason)
      },
    })
  /** Called off by what is no key of the page: a controller's button, another tool taking over. */
  const calledOff = () => {
    // What leads a drag through the views hears this too, and puts its own back first.
    if (overViews) return queueMicrotask(() => handle.cancel())
    markToolCancelConsumed()
    gesture.cancel()
  }
  const end = () => {
    if (over) return
    over = true
    dropFrame()
    emitter.off('tool:cancel', calledOff)
    stopHearing()
    const target = press?.target as Partial<Element> | null | undefined
    if (press?.pointerId !== undefined && target?.hasPointerCapture?.(press.pointerId))
      target.releasePointerCapture?.(press.pointerId)
    releaseSpatial?.()
    owners.delete(handle)
    idle?.stop()
    letGo?.()
    gesture.end()
    if (!releasing && started) dragging(false)
    // Its release is still to come, and belongs to nothing else.
    if (down && !spatial) swallowReleaseClick(press)
  }
  /** The press was lost: it does nothing any more. What is carried stays in hand. */
  const lose = (reason: GestureCancelReason = 'cancel', still = false) => {
    down = still
    if (!carried) return gesture.cancel(reason)
    if (still) swallowReleaseClick(press)
    press = null
    down = false
    kept.clear()
    dropFrame()
  }
  const start = () => {
    if (over) return false
    if (started) return true
    started = true
    if (onStart!() && !over) {
      dragging(true)
      return true
    }
    end()
    return false
  }
  const show = () => {
    cancelFrame = null
    const event = pending
    pending = null
    if (event && !over) onMove?.(event)
  }
  const move = (event: PointerEvent) => {
    if (!everyFrame) return onMove?.(event)
    pending = event
    if (cancelFrame) return
    if (typeof everyFrame === 'function') {
      const cancel = everyFrame(show)
      if (pending) cancelFrame = cancel
    } else if (typeof window.requestAnimationFrame === 'function') {
      const next = window.requestAnimationFrame(show)
      if (pending) cancelFrame = () => window.cancelAnimationFrame?.(next)
    } else show()
  }
  /** The canvas makes a click of its own from this release unless a drag is on. */
  const passOn = (event?: PointerEvent) => {
    const finish = () => {
      window.removeEventListener('pointerup', finish)
      clearTimeout(timer)
      dragging(false)
    }
    if (overViews || !event?.target || event.target === window) return dragging(false)
    dragging(true)
    const timer = setTimeout(finish, 0)
    window.addEventListener('pointerup', finish)
  }
  const release = (event?: PointerEvent) => {
    // What was not shown yet is not what is let go.
    dropFrame()
    // What follows the pointer itself is shown wherever that goes, and is kept as shown. What the
    // views lead, or a click puts down, is nowhere to be seen over a panel or outside the page.
    if (
      event &&
      (carried || overViews || !started) &&
      (!withinReach(event) || (started && onPanel(event, press)))
    ) {
      if (carried) return lose()
      down = false
      if (withinReach(event)) swallowNextClick(event)
      return gesture.cancel()
    }
    // Pressed in a view that has gone since.
    const view = carried && viewOf(press?.target)
    if (view && !isViewVisible(useEditor.getState(), view)) return lose()
    down = false
    if (!started) {
      end()
      onClick?.(event)
      return
    }
    swallowNextClick(event ?? null)
    releasing = true
    let stays = false
    try {
      // Off the watch first: what it writes, selects or arms is no reason to call it off.
      stays = gesture.finish(() => onRelease(event)) === 'carry' && !over
    } finally {
      if (stays) {
        carried = true
        // Shown for here: a click without a move puts it down as it is.
        if (event && !at) at = [event.clientX, event.clientY]
        press = null
        kept.clear()
        gesture = watch()
      } else end()
      releasing = false
      passOn(event)
    }
  }
  const foreign = (event: PointerEvent) => {
    const { type, pointerId } = event
    if (type === 'pointerdown') {
      // The first finger down is primary: the press's own has left the screen unheard.
      if (event.isPrimary && press?.pointerType && press.pointerType === event.pointerType) {
        lose()
        if (!over) carry(event)
        return
      }
      kept.add(pointerId)
    } else if (type !== 'pointermove' && !kept.has(pointerId)) {
      // A pointer down since before may be let go, but clicks nothing. The keyboard's has no id.
      if (type !== 'click' && type !== 'dblclick') return
      if (pointerId < 0) return
    }
    if (type !== 'pointermove') event.preventDefault()
    event.stopImmediatePropagation()
  }
  /** Whether a press that begins now is another pointer's: what comes of it is kept back too. */
  const keepsOut = (other: PressEvent) => {
    const { pointerId, pointerType } = pressOf(other)
    if (press?.pointerId === undefined || pointerId === undefined) return false
    if (pointerId === press.pointerId) return false
    const { isPrimary } = (other.nativeEvent ?? other) as Partial<PointerEvent>
    // The first finger down is primary: the press's own has left the screen unheard.
    if (isPrimary && pointerType && press.pointerType === pointerType) return false
    kept.add(pointerId)
    return true
  }
  const carry = (event: PointerEvent) => {
    if (event.type === 'pointermove') {
      at = [event.clientX, event.clientY]
      return move(event)
    }
    const right = event.type === 'pointerdown' && event.button === 2
    const puts = event.type === 'pointerdown' && event.button === 0 && takes(event)
    if (!right && !puts && event.type !== 'contextmenu') return
    // Before the views hear it: they would select what lies under the pointer.
    event.preventDefault()
    event.stopPropagation()
    if (right) {
      if (!onRightPress) return gesture.cancel()
      swallowReleaseClick(pressOf(event))
      return onRightPress()
    }
    if (!puts) return
    press = pressOf(event)
    down = true
    dropFrame()
    // A finger comes down where nothing has hovered; else what is put down is what is shown.
    if (event.clientX !== at?.[0] || event.clientY !== at[1]) onMove?.(event)
  }
  const key = (event: KeyboardEvent) => {
    const was = [alt, shift]
    alt = event.altKey ?? alt
    shift = event.shiftKey ?? shift
    if (event.key === 'Alt') alt = event.type === 'keydown'
    if (event.key === 'Shift') shift = event.type === 'keydown'
    if (isTypingTarget(event.target)) return
    if (alt !== was[0] || shift !== was[1]) onModifiers?.()
    if (event.type === 'keyup' || event.defaultPrevented) return
    const own = !!onKey?.(event)
    if (!own && (over || (event.key !== 'Escape' && !isHistoryShortcut(event)))) return
    event.preventDefault()
    event.stopPropagation()
    // Undo must not jump under a held pointer.
    if (!own) gesture.cancel()
  }
  /** Another button of the same pointer: the drag goes on, and nothing else begins or ends. */
  const another = (event: PointerEvent) => {
    if (event.button === undefined || event.button === press?.button) return false
    event.preventDefault()
    event.stopImmediatePropagation()
    return true
  }
  const letGoAt = (event: PointerEvent) => {
    if (!overViews || (started && onPanel(event, press))) return release(event)
    if (withinReach(event)) {
      letting = event
      down = false
      if (started) swallowNextClick(event)
    }
    // Whatever it lands on may stop it before it comes back up.
    const act = () => {
      clearTimeout(timer)
      window.removeEventListener('pointerup', act)
      if (!over) release(event)
    }
    const timer = setTimeout(act, 0)
    window.addEventListener('pointerup', act)
  }
  const hear = (heard: Event) => {
    const { type } = heard
    if (type === 'keydown' || type === 'keyup') return key(heard as KeyboardEvent)
    if (spatial) return
    // A field losing its focus to the press blurs too, which only a capture hears.
    if (type === 'blur') {
      if (press) lose('blur')
      return
    }
    const event = heard as PointerEvent
    if (!press) return carry(event)
    // Zooming with the wheel or a pinch, or a long press, takes the view from under the pointer.
    if (ELSE_MEANWHILE.has(type)) {
      event.preventDefault()
      event.stopImmediatePropagation()
      return
    }
    const { pointerId } = event
    if (press.pointerId !== undefined && pointerId !== undefined && pointerId !== press.pointerId)
      return foreign(event)
    if (type === 'pointermove') {
      alt = event.altKey ?? alt
      shift = event.shiftKey ?? shift
      if (press.pointerId !== undefined && !holds(press.button, event)) {
        // Let go while another button is down: a browser tells of that as a move.
        if (event.buttons && event.button === press.button) {
          if (!overViews || !event.target) return letGoAt(event)
          event.stopImmediatePropagation()
          event.target.dispatchEvent(alone(event, 'pointerup', 0))
          return
        }
        lose()
        if (!over) carry(event)
      } else if (overViews && event.target && event.buttons & ~BUTTON_BIT[press.button ?? 0]!) {
        event.stopImmediatePropagation()
        event.target.dispatchEvent(alone(event, 'pointermove', BUTTON_BIT[press.button ?? 0]!))
      } else if (started || (travelled(event) && start())) move(event)
    } else if (type === 'pointerup') {
      if (another(event)) return
      letGoAt(event)
    } else if (type === 'pointercancel') lose()
    else if (type === 'lostpointercapture') {
      if (event.target === press.target) lose('cancel', true)
    } else if (type === 'pointerdown') {
      if (another(event)) return
      // Let go unheard: this press starts something else.
      lose()
      if (!over) carry(event)
    }
  }

  const handle: HeldPress = {
    get active() {
      return !over
    },
    get alt() {
      return alt
    },
    get shift() {
      return shift
    },
    start,
    lets: (event) => !over && event === letting,
    end,
    cancel: (reason = 'cancel') => {
      if (!over) gesture.cancel(reason)
    },
  }
  let releaseSpatial: (() => void) | null = null
  let letGo: (() => void) | null = null
  let idle: ReturnType<typeof watchIdle> | null = null
  let gesture = watch()
  owners.set(handle, { press: () => press, keepsOut, quiets: () => started && !overViews })
  letGo = acquireSceneInteraction()
  idle = watchIdle(() => handle.cancel())
  emitter.on('tool:cancel', calledOff)
  if (started && !carried) dragging(true)
  stopHearing = watchPressEvents(HEARD, hear)
  if (spatial)
    releaseSpatial = spatialPointerInput.capture(spatial.pointerId, {
      onMove: (ray) => {
        idle?.hear()
        if (!over) spatial.onMove(ray)
      },
      onRelease: () => release(),
      onCancel: () => handle.cancel(),
    })
  else {
    try {
      const target = press?.target as Partial<Element> | null | undefined
      if (press?.pointerId !== undefined && !overViews) target?.setPointerCapture?.(press.pointerId)
    } catch {
      // The pointer is already gone, or was never the browser's; the window still hears it.
    }
  }
  return handle
}
