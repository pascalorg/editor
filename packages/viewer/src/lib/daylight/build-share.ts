const MIN_SLICE_MS = 8
/** The most a first task may already spend (see build-budget.ts). */
const MAX_SLICE_MS = 48
const REST_SHARE = 0.4

/**
 * What a resumed room build may spend while the camera rests. A scene that draws back to back runs
 * background tasks only every hundred milliseconds or so: at 8 ms each, a four-second build took
 * over a minute and its probes never started. The slice grows with the wait it follows, so the
 * build keeps a steady share of the main thread. An idle one still yields every 8 ms.
 */
export function resumedBuildBudget(waitedMs: number): number {
  return Math.min(MAX_SLICE_MS, Math.max(MIN_SLICE_MS, waitedMs * REST_SHARE))
}
