import { expect, test } from 'bun:test'
import { readPerfLongTasks, recordPerfLongTask } from './perf-long-tasks'

test('navigation totals retain long tasks after the sample window rolls over', () => {
  const before = readPerfLongTasks()
  recordPerfLongTask({ startTime: 0, duration: 200 })
  for (let i = 1; i <= 1024; i++) recordPerfLongTask({ startTime: i * 100, duration: 50 })
  const after = readPerfLongTasks()
  expect(after.count - before.count).toBe(1025)
  expect(after.totalMs - before.totalMs).toBe(51_400)
  expect(after.maxMs).toBeGreaterThanOrEqual(200)
})
