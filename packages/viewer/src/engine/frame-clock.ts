export type EngineFrameClock = {
  readonly currentTime: number
  sample(wallTimeMs: number, intervalMs: number): number | null
  step(seconds: number): number
  /** Wake from rest at `wallTimeMs`: advance one interval rather than the full rest duration. */
  resume(wallTimeMs: number, intervalMs: number): number
  /** Drop the wall-time baseline after a pause/restart while keeping `currentTime` monotonic. */
  resetBaseline(): void
}

/**
 * Monotonic synthetic clock for the engine loop. The first rAF sample sets the
 * wall-time baseline instead of treating browser process uptime as elapsed frame
 * time, and sub-interval remainders carry into the next sample to stay on cap.
 */
export function createEngineFrameClock(initialTime = 0): EngineFrameClock {
  let frameTime = initialTime
  let previousWallTime: number | null = null

  return {
    get currentTime() {
      return frameTime
    },
    sample(wallTimeMs, intervalMs) {
      if (previousWallTime === null) {
        previousWallTime = wallTimeMs
        return null
      }

      const elapsedMs = wallTimeMs - previousWallTime
      if (elapsedMs < intervalMs) return null

      const remainderMs = elapsedMs % intervalMs
      frameTime += (elapsedMs - remainderMs) / 1000
      previousWallTime = wallTimeMs - remainderMs
      return frameTime
    },
    step(seconds) {
      const clamped = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
      frameTime += clamped
      return frameTime
    },
    resume(wallTimeMs, intervalMs) {
      previousWallTime = wallTimeMs
      frameTime += intervalMs / 1000
      return frameTime
    },
    resetBaseline() {
      previousWallTime = null
    },
  }
}
