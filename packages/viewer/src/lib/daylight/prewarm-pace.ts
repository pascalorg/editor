/** Work in one frame of a view at rest, and of one that moves. One step can go over it. */
const REST_SLICE_MS = 3
/**
 * At rest, a frame that keeps the main thread for long gets a slice in proportion. With the same
 * few milliseconds every half second, a large scene would be left long before its turn comes.
 */
const REST_SHARE = 0.1
const MAX_REST_SLICE_MS = 50
const MOVING_SLICE_MS = 2
/**
 * A moving view is only worked under after this many light frames in a row: on time for 60 Hz, and
 * with their own work done before half of the time to the next one.
 */
const LIGHT_FRAMES = 4
const ON_TIME_MS = 20
/** Some steps cannot be cut. After one of this length the rest waits for the view to stop. */
const LONG_STEP_MS = 6

export type PrewarmPace = {
  /**
   * Before each step of the work. Goes on at once while there is time left in the slice: on a busy
   * thread, a yield costs a whole frame. Resolves with false once there is nothing to work for.
   */
  step(): Promise<boolean>
  /** Like `step`, and never in the same frame as the last one. */
  nextFrame(): Promise<boolean>
  /** Goes on at once while there is time left in the slice. For loops with many short steps. */
  breathe(): Promise<boolean> | boolean
  /** Waits for work that is not done on the main thread. */
  outside<T>(work: Promise<T>): Promise<T>
  /** Ends the wait in progress, for `isStopped` to be read again. */
  wake(): void
}

/**
 * Cuts the work into slices, at most one per frame. They start in a task of their own after the
 * callbacks of the frame, and wait while the user drags or a moving view has frames to miss.
 */
export function createPrewarmPace({
  isIdle,
  isHeld,
  isStopped,
  onWork,
  requestFrame,
  now = () => performance.now(),
}: {
  /** The view is at rest: a long frame is not seen. */
  isIdle: () => boolean
  /** Nothing may run now, however light the frames are. */
  isHeld: () => boolean
  isStopped: () => boolean
  /** After each step: how long it kept the main thread, and the whole slice so far. */
  onWork?: (stepMs: number, sliceMs: number) => void
  /** Gives the callback the time the frame started at, on the clock of `now`. */
  requestFrame: (callback: (time: number) => void) => unknown
  now?: () => number
}): PrewarmPace {
  /** The work that the slice has time for, and the work done in it. */
  let budgetMs = 0
  let sliceMs = 0
  let tooLong = false
  /** When the step in progress started, or null between two steps. */
  let started: number | null = null
  let wake: (() => void) | null = null

  const endStep = () => {
    if (started === null) return
    const ms = now() - started
    started = null
    sliceMs += ms
    tooLong ||= ms > LONG_STEP_MS
    onWork?.(ms, sliceMs)
  }
  const wait = <T>(start: (done: (value?: T) => void) => void) =>
    new Promise<T | undefined>((resolve) => {
      const done = (value?: T) => {
        if (wake === end) wake = null
        resolve(value)
      }
      const end = () => done()
      wake = end
      start(done)
    })
  const nextTask = () => wait<void>((done) => setTimeout(done, 0))
  const hasTime = () => started !== null && sliceMs + now() - started < budgetMs

  const nextFrame = async () => {
    endStep()
    let last: number | null = null
    let light = 0
    while (!isStopped()) {
      const time = await wait<number>(requestFrame)
      if (time === undefined) continue
      await nextTask()
      const gap = last === null ? Number.POSITIVE_INFINITY : time - last
      last = time
      light = gap < ON_TIME_MS && now() - time < gap / 2 ? light + 1 : 0
      const idle = isIdle()
      if (idle) tooLong = false
      else if (tooLong || isHeld() || light < LIGHT_FRAMES) continue
      if (isStopped()) break
      started = now()
      const frameMs = started - time
      budgetMs = idle
        ? Math.min(Math.max(frameMs * REST_SHARE, REST_SLICE_MS), MAX_REST_SLICE_MS)
        : MOVING_SLICE_MS
      sliceMs = 0
      return true
    }
    return false
  }

  return {
    nextFrame,
    async step() {
      if (!hasTime()) return nextFrame()
      endStep()
      started = now()
      return !isStopped()
    },
    breathe: () => hasTime() || nextFrame(),
    async outside(work) {
      endStep()
      try {
        return await work
      } finally {
        started = now()
        // Frames may have gone by, and the view may have left its rest.
        if (!isIdle()) budgetMs = 0
      }
    },
    wake: () => wake?.(),
  }
}
