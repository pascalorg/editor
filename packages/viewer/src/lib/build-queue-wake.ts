/**
 * Keeps an on-demand loop awake while a mounted system still has builds to drain.
 *
 * The loop's own pending-work rule measures progress in wall time: a count that has not moved for
 * `PENDING_WORK_STALL_MS` stops asking for frames. One frame that spends longer than that
 * compiling pipelines, or a build waiting on a worker, reads as such a stall, and the loop rests
 * on queues nothing will wake it for. Progress is counted here in frames as well, so a slow frame
 * is one step and not a verdict.
 */

/** Frames the drainable count may hold still before the queue counts as stuck. */
export const BUILD_WAKE_STALL_FRAMES = 120
/** And the time it must also have held still: a worker result may take seconds at full frame rate. */
export const BUILD_WAKE_STALL_MS = 15_000

export type BuildQueueStall = {
  owner: string
  ageMs: number
  frames: number
  remaining: number
}

export type BuildQueueWake = {
  /**
   * Once per frame, with the builds a mounted system can still drain. True while the loop should
   * be held awake: work remains and has moved within both stall windows.
   */
  wanted(drainable: number, now: number): boolean
}

export function createBuildQueueWake(
  stallFrames = BUILD_WAKE_STALL_FRAMES,
  stallMs = BUILD_WAKE_STALL_MS,
  owner = 'builds',
  report?: (stall: BuildQueueStall) => void,
): BuildQueueWake {
  let lastDrainable = 0
  let stillFrames = 0
  let reported = false
  let movedAt = Number.NEGATIVE_INFINITY
  return {
    wanted(drainable, now) {
      if (drainable !== lastDrainable) {
        lastDrainable = drainable
        stillFrames = 0
        movedAt = now
        reported = false
      } else {
        stillFrames += 1
      }
      if (drainable === 0) return false
      const ageMs = now - movedAt
      if (stillFrames < stallFrames || ageMs < stallMs) return true
      if (!reported) {
        reported = true
        report?.({ owner, ageMs, frames: stillFrames, remaining: drainable })
      }
      return false
    },
  }
}
