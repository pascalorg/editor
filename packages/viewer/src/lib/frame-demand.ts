/**
 * Render on demand: what asks a resting viewport for frames.
 *
 * A viewer whose loop runs on demand draws only while something changes. A
 * request draws frames for a settle period, long enough for camera damping,
 * temporal anti-aliasing and eased fades to finish; anything still moving
 * after that asks again each frame (`invalidate()` inside `useFrame`). A hold
 * keeps frames coming until released, for modes that move every frame on
 * their own (a walkthrough, a followed camera).
 *
 * Module-level so a call site deep in a plugin or tool needs no handle on the
 * viewer. A viewer with a continuous loop ignores all of it.
 */

/** How long one request keeps frames coming. */
export const FRAME_SETTLE_MS = 1500

/**
 * Pending build work that stops moving for this long no longer keeps the loop
 * awake: a mark no system will ever clear must not cost frames for the session.
 */
export const PENDING_WORK_STALL_MS = 3000

type FrameRequestListener = (reason: string) => void

const listeners = new Set<FrameRequestListener>()
let holds = 0

/** Ask every on-demand viewer for frames. `reason` names the source for the `?perf` probe. */
export function requestViewerFrame(reason = 'request'): void {
  for (const listener of listeners) listener(reason)
}

/** Keep frames coming until the returned release is called. Holds nest. */
export function holdViewerFrames(reason = 'hold'): () => void {
  holds += 1
  requestViewerFrame(reason)
  let released = false
  return () => {
    if (released) return
    released = true
    holds -= 1
    requestViewerFrame(reason)
  }
}

export function areViewerFramesHeld(): boolean {
  return holds > 0
}

/** For the frame loop: called on every request. */
export function subscribeViewerFrameRequests(listener: FrameRequestListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The parts of a camera-controls instance (yomotsu/camera-controls) the loop listens to. */
type CameraControlsLike = {
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
  _needsUpdate?: boolean
}

function isCameraControls(value: unknown): value is CameraControlsLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_needsUpdate' in value &&
    typeof (value as CameraControlsLike).addEventListener === 'function'
  )
}

/**
 * Wakes the loop for every move of a camera-controls instance, user or code.
 * The controls apply a move only inside `update()`, which runs from a frame,
 * and a move without transition (`rotateTo(a, p, false)`, `setLookAt`, a fit)
 * dispatches no event until then: every method marks `_needsUpdate`, so that
 * flag is the one place to hear it. A transition holds frames until the
 * controls rest. Returns the undo, or null when `controls` is something else.
 */
export function watchCameraControls(
  controls: unknown,
  wake: (reason: string) => void,
): (() => void) | null {
  if (!isCameraControls(controls)) return null
  const own = Object.getOwnPropertyDescriptor(controls, '_needsUpdate')
  if (own && !('value' in own)) return null
  let needsUpdate = controls._needsUpdate === true
  Object.defineProperty(controls, '_needsUpdate', {
    configurable: true,
    enumerable: true,
    get: () => needsUpdate,
    set: (value: boolean) => {
      needsUpdate = value
      if (value) wake('camera')
    },
  })

  let release: (() => void) | null = null
  const hold = () => {
    release ??= holdViewerFrames('camera')
  }
  const settle = () => {
    release?.()
    release = null
  }
  const events = { transitionstart: hold, wake: hold, rest: settle, sleep: settle }
  for (const [type, listener] of Object.entries(events)) controls.addEventListener(type, listener)
  if (needsUpdate) wake('camera')

  return () => {
    for (const [type, listener] of Object.entries(events))
      controls.removeEventListener(type, listener)
    settle()
    Object.defineProperty(controls, '_needsUpdate', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: needsUpdate,
    })
  }
}

export type FrameDemand = {
  /** Something changed at `now`: frames are wanted for the settle period. */
  request(now: number): void
  /**
   * Whether the frame at `now` should be drawn. `pendingWork` counts the scene
   * builds still to run; it keeps frames coming while it moves, and stops
   * keeping them once it has held still for `PENDING_WORK_STALL_MS`.
   */
  wanted(now: number, pendingWork: number, held: boolean): boolean
}

export function createFrameDemand(
  settleMs = FRAME_SETTLE_MS,
  stallMs = PENDING_WORK_STALL_MS,
): FrameDemand {
  let activeUntil = Number.NEGATIVE_INFINITY
  let lastWork = 0
  let workMovedAt = Number.NEGATIVE_INFINITY
  return {
    request(now) {
      if (now + settleMs > activeUntil) activeUntil = now + settleMs
    },
    wanted(now, pendingWork, held) {
      if (pendingWork !== lastWork) {
        lastWork = pendingWork
        workMovedAt = now
      }
      if (held || now < activeUntil) return true
      return pendingWork > 0 && now - workMovedAt < stallMs
    },
  }
}

// ── Diagnostics for the `?perf` probe ─────────────────────────────────────────

const wakeCounts: Record<string, number> = {}
let mode: 'continuous' | 'on-demand' | null = null
let resting = false
let restCount = 0

/** The loop woke from rest for `reason`. */
export function noteFrameWake(reason: string): void {
  wakeCounts[reason] = (wakeCounts[reason] ?? 0) + 1
}

/** The mounted loop's mode, null while none runs. */
export function noteFrameMode(next: 'continuous' | 'on-demand' | null): void {
  mode = next
}

export function noteFrameRest(isResting: boolean): void {
  if (isResting && !resting) restCount += 1
  resting = isResting
}

/** The loop's mode, whether an on-demand loop is resting, how often it rested, and what woke it. */
export function readFrameDemand(): {
  mode: 'continuous' | 'on-demand' | null
  resting: boolean
  rests: number
  wakes: Record<string, number>
} {
  return { mode, resting, rests: restCount, wakes: { ...wakeCounts } }
}
