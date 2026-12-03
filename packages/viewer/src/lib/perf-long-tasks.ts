import { recordPerfSample } from './perf-tracks'

// The browser Long Tasks API only exposes tasks >= 50 ms, not every JS task.
const tasks: Array<{ startTime: number; duration: number }> = []
let observer: PerformanceObserver | undefined
export function recordPerfLongTask(entry: { startTime: number; duration: number }): void {
  recordPerfSample('long-task', entry.duration)
  tasks.push({ startTime: entry.startTime, duration: entry.duration })
  if (tasks.length > 1024) tasks.shift()
}
export function setPerfLongTaskObserver(value: PerformanceObserver): void {
  observer = value
}
export function longestPerfLongTask(from: number, to: number): number | null {
  if (!observer) return null
  for (const entry of observer.takeRecords()) recordPerfLongTask(entry)
  return tasks.reduce(
    (longest, task) =>
      task.startTime < to && task.startTime + task.duration > from
        ? Math.max(longest, task.duration)
        : longest,
    0,
  )
}
