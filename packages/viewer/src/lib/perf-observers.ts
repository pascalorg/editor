import { PERF_OVERLAY_ENABLED } from './gpu-perf'
import { recordPerfLongTask, setPerfLongTaskObserver } from './perf-long-tasks'

let initialized = false

export function initPerfObservers(): void {
  if (!PERF_OVERLAY_ENABLED || initialized) return
  initialized = true

  try {
    if (!PerformanceObserver.supportedEntryTypes.includes('longtask')) return
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        recordPerfLongTask(entry)
      }
    })
    observer.observe({ type: 'longtask', buffered: true })
    setPerfLongTaskObserver(observer)
  } catch {}
}
