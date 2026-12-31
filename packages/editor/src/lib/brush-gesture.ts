import { type DocumentTx, emitter, type GesturePreview } from '@pascal-app/core'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { strokePointerAction } from '../components/tools/site/stroke-pointer-ownership'
import { markToolCancelConsumed } from '../hooks/use-keyboard'
import { type RunningGesture, runGesture } from './run-gesture'
import { swallowNextClick, swallowReleaseClick } from './swallow-click'

/**
 * One press-and-drag brush lifecycle, shared by every tool that paints a stroke
 * (lawn strokes, terrain dabs). The gesture owns the pointer, the camera guard,
 * every way a stroke can end and the single commit; each consumer owns only what
 * its stroke means. There is no shared stroke schema: a lawn keeps vector
 * strokes, terrain keeps a height field.
 */
export type BrushConsumer<S, P> = {
  /** Diagnostics and the history label. */
  kind: string
  /** The interaction scope the stroke holds while it is live, if it steps other controls back. */
  scope?: 'painting' | 'sculpting'
  /** Hears presses made with Shift, Ctrl or Meta held as well; else they start nothing. */
  modified?: boolean
  /** The first sample of a press; null refuses it (the consumer says why). */
  start(point: P, press: BrushPress): S | null
  /**
   * One pointer sample: `apply` changed the stroke, `skip` changed nothing, and
   * `full` did not fit, so the stroke keeps what it has and takes no more.
   */
  sample(state: S, point: P): 'apply' | 'skip' | 'full'
  /** The live preview of the stroke so far. Previews never write the scene. */
  preview(state: S): GesturePreview
  /**
   * The camera moved under a held brush (a drag, a pinch or a wheel zoom, with or without pointer
   * motion); samples are skipped meanwhile, and the next one must not join the last.
   */
  cameraMoved?(state: S): void
  /**
   * Asked after every edit and editor change: whether the stroke no longer applies (its target
   * changed or went away). One that now looks different calls `show` to preview it again.
   */
  stale?(state: S, show: () => void): boolean
  /**
   * The owning pointer let go at `point`, or Enter was pressed: write the stroke, drop it, or go
   * on as if nothing happened. By default a release writes and Enter does nothing.
   */
  settle?(state: S, how: 'release' | 'finish', point: P | null): 'commit' | 'drop' | 'ignore'
  /** The one authored write, as one undo step. */
  commit(state: S, tx: DocumentTx): void
  /** The write is done and the stroke has ended. */
  committed?(state: S): void
  /** Runs once when the stroke ends, however it ends. */
  end?(state: S): void
}

export type BrushPress = {
  pointerId: number
  button: number
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
}

type CaptureTarget = Pick<Element, 'hasPointerCapture' | 'releasePointerCapture'> &
  Partial<Pick<Element, 'setPointerCapture'>>

export type BrushGesture<S, P> = {
  /** The live stroke, or null between strokes. */
  readonly state: S | null
  /** Whether the stroke stopped taking samples because the next one did not fit. */
  readonly full: boolean
  /** A press: starts a stroke, or abandons the live one for a second pointer (pinch). */
  down(press: BrushPress, point: P | null, capture?: CaptureTarget): 'begin' | 'abandon' | 'ignore'
  move(pointerId: number, point: P | null): 'apply' | 'skip' | 'ignore'
  /** The owning pointer's release ends the stroke once; any other release is ignored. */
  up(pointerId: number, point?: () => P | null): boolean
  /** Enter: whether it ended the stroke. */
  finish(): boolean
  /** The browser took the pointer away: abandon, never commit. */
  pointerCancel(pointerId: number): boolean
  /** Given `again`, the drawing button is still down: the stroke takes the pointer back. */
  lostCapture(pointerId: number, again?: CaptureTarget): boolean
  /** Escape, blur, unmount: drops the live stroke. Returns whether one was live. */
  cancel(): boolean
}

/** Calls `listener` each time a camera move begins; returns the unsubscribe. */
type CameraWatch = (listener: () => void) => () => void
const watchViewerCamera: CameraWatch = (listener) =>
  useViewer.subscribe((next, previous) => {
    if (next.cameraDragging && !previous.cameraDragging) listener()
  })

/** The one stroke being drawn, in whichever view: a second pointer in any view ends it. */
let held: { pointerId: number; cancel: () => void } | null = null

export function createBrushGesture<S, P>(
  consumer: BrushConsumer<S, P>,
  options: {
    isCameraDragging?: () => boolean
    watchCamera?: CameraWatch
    /** The view it is pressed in: hiding that ends the stroke. */
    view?: string
  } = {},
): BrushGesture<S, P> {
  const cameraDragging = options.isCameraDragging ?? (() => useViewer.getState().cameraDragging)
  const watchCamera = options.watchCamera ?? (options.isCameraDragging ? null : watchViewerCamera)
  let state: S | null = null
  let owner: number | null = null
  let full = false
  let running: RunningGesture<S> | null = null

  const publish = () => {
    if (state !== null) running?.preview(state)
  }
  const apply = (point: P) => {
    if (state === null || full) return 'skip' as const
    const outcome = consumer.sample(state, point)
    if (outcome === 'full') full = true
    if (outcome === 'apply') publish()
    return outcome === 'apply' ? ('apply' as const) : ('skip' as const)
  }
  const cancel = () => {
    if (!running?.active) return false
    running.cancel()
    return true
  }
  const settle = (how: 'release' | 'finish', point: P | null) => {
    if (state === null || !running) return false
    const stroke = state
    const outcome =
      consumer.settle?.(stroke, how, point) ?? (how === 'release' ? 'commit' : 'ignore')
    if (outcome === 'ignore') return false
    if (outcome === 'drop') running.end()
    else {
      running.commit()
      consumer.committed?.(stroke)
    }
    return true
  }

  return {
    get state() {
      return state
    },
    get full() {
      return full
    },
    down(press, point, capture) {
      // Ownership comes first: a second finger landing is a pinch even when the
      // browser marks it non-primary, so it must abandon before any filter runs.
      const action = strokePointerAction({
        event: 'down',
        pointerId: press.pointerId,
        ownerPointerId: held?.pointerId ?? null,
      })
      if (action === 'abandon') {
        held?.cancel()
        return 'abandon'
      }
      if (
        press.button !== 0 ||
        (!consumer.modified && (press.ctrlKey || press.metaKey || press.shiftKey)) ||
        point === null ||
        cameraDragging()
      )
        return 'ignore'
      const next = consumer.start(point, press)
      if (next === null) return 'ignore'
      const started = next
      const mine = { pointerId: press.pointerId, cancel }
      let unwatch: (() => void) | undefined
      running = runGesture<S>(
        {
          begin() {},
          preview: (stroke) => consumer.preview(stroke),
          commit: (tx) => consumer.commit(started, tx),
          cancel() {},
        },
        {
          kind: consumer.kind,
          scope: consumer.scope && { kind: consumer.scope },
          stale: () => consumer.stale?.(started, publish) ?? false,
          view: options.view,
          onEnd: () => {
            unwatch?.()
            state = null
            owner = null
            if (held === mine) held = null
            full = false
            running = null
            consumer.end?.(started)
          },
        },
      )
      // Held only once it runs: a start that throws leaves nothing in the way of the next press.
      state = started
      owner = press.pointerId
      held = mine
      full = false
      // A camera move can start without any pointer motion (a wheel zoom under a held button).
      unwatch = watchCamera?.(() => consumer.cameraMoved?.(started)) as typeof unwatch
      if (capture) running.capturePointer(capture, press.pointerId)
      publish()
      apply(point)
      return 'begin'
    },
    move(pointerId, point) {
      if (
        strokePointerAction({ event: 'move', pointerId, ownerPointerId: owner }) !== 'apply' ||
        state === null
      )
        return 'ignore'
      if (cameraDragging()) {
        consumer.cameraMoved?.(state)
        return 'skip'
      }
      return point === null ? 'skip' : apply(point)
    },
    up(pointerId, point) {
      return (
        strokePointerAction({ event: 'up', pointerId, ownerPointerId: owner }) === 'commit' &&
        settle('release', (consumer.settle && point?.()) ?? null)
      )
    },
    finish: () => settle('finish', null),
    pointerCancel(pointerId) {
      return strokePointerAction({ event: 'cancel', pointerId, ownerPointerId: owner }) ===
        'abandon'
        ? cancel()
        : false
    },
    lostCapture(pointerId, again) {
      if (pointerId !== owner) return false
      if (!again) return cancel()
      running?.capturePointer(again, pointerId)
      return false
    },
    cancel,
  }
}

type BrushInputTarget = Pick<HTMLElement | SVGElement, 'addEventListener' | 'removeEventListener'> &
  CaptureTarget

/**
 * The DOM adapter both views use. Presses come from the view's own element
 * (canvas or plan), in the bubble phase so handles on it mark their presses first; releases,
 * cancels and blur are watched on the window so a stroke released outside the view still ends,
 * and the click that follows a stroke's release is swallowed. Escape arrives on `tool:cancel`:
 * the first one cancels a live stroke, the next falls through and leaves the tool.
 */
export function installBrushInput<S, P>(args: {
  element: BrushInputTarget
  gesture: BrushGesture<S, P>
  /** Where a pointer lands in the consumer's stroke space; the live stroke is passed while one is. */
  point: (event: PointerEvent, state: S | null) => P | null
  /** The brush cursor, between and during strokes; null when the pointer leaves. */
  hover?: (point: P | null) => void
  /** Presses another control already owns (handles, menus). */
  ignorePress?: (event: PointerEvent) => boolean
}) {
  const { element, gesture } = args
  let space = false
  const navigation = (event: PointerEvent) =>
    space || isTypingTarget(event.target) || !!(event.buttons & 0b110)
  const down = (event: PointerEvent) => {
    if (args.ignorePress?.(event)) return
    const point = navigation(event) ? null : args.point(event, gesture.state)
    // Never stop the press: camera controls must still see both fingers of a pinch.
    if (gesture.down(event, point, element) === 'begin') event.preventDefault()
  }
  /** Beside a stroke, in either view, another pointer moves nothing. */
  const isBeside = (event: PointerEvent) => !!held && held.pointerId !== event.pointerId
  const move = (event: PointerEvent) => {
    // With no stroke and no cursor to draw, a move has nothing to aim.
    if (gesture.state === null && !args.hover) return
    if (isBeside(event)) return
    const point = args.point(event, gesture.state)
    args.hover?.(point)
    // Held to look around, the pointer draws nothing.
    gesture.move(event.pointerId, navigation(event) ? null : point)
  }
  const up = (event: PointerEvent) => {
    // The click of the release that ended a stroke is part of the stroke: it must not select or
    // enter what lies under it, in either view.
    const point = () => (navigation(event) ? null : args.point(event, gesture.state))
    if (gesture.up(event.pointerId, point)) swallowNextClick(event)
  }
  const pointerCancel = (event: PointerEvent) => {
    gesture.pointerCancel(event.pointerId)
  }
  const lostCapture = (event: PointerEvent) => {
    // Camera controls let go of the pointer with their own button, the drawing one still down.
    gesture.lostCapture(event.pointerId, event.buttons & 1 ? element : undefined)
  }
  const leave = (event: PointerEvent) => {
    if (!isBeside(event)) args.hover?.(null)
  }
  const blur = () => {
    space = false
    gesture.cancel()
  }
  const keyDown = (event: KeyboardEvent) => {
    if (isTypingTarget(event.target)) return
    if (event.code === 'Space') space = true
    if (event.key !== 'Enter' || !gesture.finish()) return
    // Nor does it press the button that has the focus.
    event.preventDefault()
    swallowReleaseClick()
  }
  const keyUp = (event: KeyboardEvent) => {
    if (event.code === 'Space') space = false
  }
  const toolCancel = () => {
    if (gesture.cancel()) markToolCancelConsumed()
  }
  element.addEventListener('pointerdown', down as EventListener)
  element.addEventListener('pointermove', move as EventListener)
  element.addEventListener('pointerleave', leave as EventListener)
  element.addEventListener('lostpointercapture', lostCapture as EventListener)
  window.addEventListener('pointerup', up, true)
  window.addEventListener('pointercancel', pointerCancel, true)
  window.addEventListener('blur', blur)
  window.addEventListener('keydown', keyDown, true)
  window.addEventListener('keyup', keyUp, true)
  emitter.on('tool:cancel', toolCancel)
  return () => {
    element.removeEventListener('pointerdown', down as EventListener)
    element.removeEventListener('pointermove', move as EventListener)
    element.removeEventListener('pointerleave', leave as EventListener)
    element.removeEventListener('lostpointercapture', lostCapture as EventListener)
    window.removeEventListener('pointerup', up, true)
    window.removeEventListener('pointercancel', pointerCancel, true)
    window.removeEventListener('blur', blur)
    window.removeEventListener('keydown', keyDown, true)
    window.removeEventListener('keyup', keyUp, true)
    emitter.off('tool:cancel', toolCancel)
    // Unmounting mid-stroke (tool or view switch) must not leave live state armed.
    gesture.cancel()
    args.hover?.(null)
  }
}
