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
 * How much of the settle period one frame can use up. A frame that compiles cold pipelines holds
 * the browser for seconds: counted whole, it would be the last one drawn, before what the request
 * was for (a texture that landed, an exposure easing in) is on screen. A viewport that is always
 * slow still rests, after `FRAME_SETTLE_MS / FRAME_SETTLE_SHARE_MS` frames.
 */
export const FRAME_SETTLE_SHARE_MS = 100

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

const afterFrame = new Set<() => void>()

/**
 * Runs `callback` once, after the next frame a viewer engine finishes (its render included):
 * the moment resources the previous frame drew with can be released. Returns what takes it back.
 */
export function afterNextViewerFrame(callback: () => void, reason = 'after-frame'): () => void {
  afterFrame.add(callback)
  requestViewerFrame(reason)
  return () => {
    afterFrame.delete(callback)
  }
}

/** For the frame loop: called at the end of every frame. */
export function flushAfterViewerFrame(): void {
  if (afterFrame.size === 0) return
  const callbacks = [...afterFrame]
  afterFrame.clear()
  for (const callback of callbacks) callback()
}

export type FrameDemand = {
  /** Something changed at `now`: frames are wanted for the settle period. */
  request(now: number): void
  /** The last frame took `ms`, up to the next one: what exceeds its share does not count. */
  frameTook(ms: number): void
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
    frameTook(ms) {
      if (ms > FRAME_SETTLE_SHARE_MS) activeUntil += ms - FRAME_SETTLE_SHARE_MS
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
