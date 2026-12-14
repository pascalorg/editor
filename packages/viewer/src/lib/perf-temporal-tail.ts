import { PERF_OVERLAY_ENABLED } from './gpu-perf'
import { perfPendingWork } from './perf-pending-work'

let cycle = 0
let frames = 0
let revision = -1
export function advanceTemporalTail(jitterCycle: number): void {
  if (!PERF_OVERLAY_ENABLED) return
  cycle = jitterCycle
  if (revision !== perfPendingWork.revision || perfPendingWork.size) frames = 0
  else frames++
  revision = perfPendingWork.revision
}
export function temporalTailRemaining(): number {
  return Math.max(0, cycle - frames)
}

export function resetTemporalTail(): void {
  if (PERF_OVERLAY_ENABLED) frames = 0
}
