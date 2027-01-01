import { onWalkthroughEvents } from '../../../lib/walkthrough-events'
import useViewer from '../../../store/use-viewer'
import { listenToPointerLook } from './pointer-look'

export type DriverPointerOptions = {
  canvas: HTMLCanvasElement
  /** Something lies over the scene, and the pointer is its own. */
  covered: () => boolean
  /** The host holds the view as it is. */
  still: () => boolean
  /** Whether a lost pointer only pauses the driver. Otherwise it ends the drive, as in a walk. */
  staysOnUnlock: () => boolean
  /** Pixels the mouse went, with the pointer locked or by dragging. */
  turn: (dx: number, dy: number) => void
  /** The driver let go of the car to use the pointer. */
  onPause: () => void
  onLeave: () => void
}

const ask = (canvas: HTMLCanvasElement) => {
  // Refused without a recent gesture: a click or the next key asks again, and dragging looks.
  canvas.requestPointerLock?.()?.catch?.(() => {})
}

/**
 * For the very click or key that starts a drive, before the page goes fullscreen: that uses the
 * gesture up, and once the drive is mounted it is too late to ask.
 */
export function takeDriverPointer() {
  const viewer = useViewer.getState()
  if (!viewer.walkthroughMode || viewer.walkthroughMovement !== 'drive') return
  if (viewer.walkthroughSuspended || viewer.walkthroughInputMode === 'touch') return
  const canvas = document.querySelector<HTMLCanvasElement>('[data-pascal-viewer-3d] canvas')
  if (canvas && document.pointerLockElement !== canvas) ask(canvas)
}

/**
 * The driver's mouse, which works as in the walk and the drone: locked it turns the head, P frees it
 * for the HUD, and P or a click on the scene takes it back. Esc with the pointer locked only reaches
 * the page as a lost lock.
 */
export function createDriverPointer(options: DriverPointerOptions) {
  const { canvas, covered, still, staysOnUnlock, turn, onPause, onLeave } = options
  const locked = () => document.pointerLockElement === canvas
  const touch = useViewer.getState().walkthroughInputMode === 'touch'
  /** Whether the drive has had the pointer, and so can lose it. */
  let held = locked()
  let paused = false

  const setPaused = (value: boolean) => {
    paused = value
    useViewer.getState().setWalkthroughSuspended(value)
    if (value) onPause()
  }
  const pause = () => {
    setPaused(true)
    if (locked()) document.exitPointerLock()
  }
  const lock = () => {
    if (!touch && !locked() && !covered()) ask(canvas)
  }
  const onChange = () => {
    if (locked()) {
      held = true
      if (covered()) pause()
      else setPaused(false)
      return
    }
    if (!held || paused) return
    held = false
    if (staysOnUnlock()) setPaused(true)
    else onLeave()
  }

  const stopLooking = touch
    ? () => {}
    : listenToPointerLook({ canvas, still, covered, turn, press: () => false })
  const stopWatching = onWalkthroughEvents({ pointerlockchange: onChange })
  lock()

  return {
    get paused() {
      return paused
    },
    /** P. */
    toggle: () => (locked() ? pause() : lock()),
    /**
     * Any other key of a driver who has not let go: a gesture to ask with, if the browser refused
     * the one that started the drive.
     */
    take: () => paused || held || lock(),
    /** An overlay opened over the scene. */
    yield: () => locked() && pause(),
    dispose() {
      stopLooking()
      stopWatching()
      const viewer = useViewer.getState()
      viewer.setWalkthroughSuspended(false)
      // The walk that follows keeps the pointer: to free it now would cost its driver a click.
      const walks = viewer.walkthroughMode && viewer.walkthroughMovement !== 'drive'
      if (locked() && !walks) document.exitPointerLock()
    },
  }
}
