// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { afterEach, expect, test } from 'bun:test'
import { scheduleDaylightTask } from './build-task'

const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'scheduler')
const setScheduler = (value: unknown) =>
  Object.defineProperty(globalThis, 'scheduler', { configurable: true, value })
afterEach(() => {
  if (descriptor) Object.defineProperty(globalThis, 'scheduler', descriptor)
  else Reflect.deleteProperty(globalThis, 'scheduler')
})

test('postTask runs user-visible, yields a turn for zero delays, and cancellation aborts', () => {
  const posted: { run: () => void; priority: string; signal: AbortSignal; delay: number }[] = []
  setScheduler({
    postTask(run: () => void, options: { priority: string; signal: AbortSignal; delay: number }) {
      posted.push({ run, ...options })
      return Promise.resolve()
    },
  })
  let calls = 0
  const cancel = scheduleDaylightTask(() => calls++, 100)
  scheduleDaylightTask(() => {})
  expect(posted.map(({ priority, delay }) => [priority, delay])).toEqual([
    ['user-visible', 100],
    ['user-visible', 1],
  ])
  posted[0]!.run()
  expect(calls).toBe(1)
  expect(posted[0]!.signal.aborted).toBe(false)
  cancel()
  expect(posted[0]!.signal.aborted).toBe(true)
})

test('fallback gives queued input a turn between chunks and drops cancelled continuations', async () => {
  setScheduler(undefined)
  const turns: string[] = []
  const delayed = scheduleDaylightTask(() => turns.push('delayed'), 5)
  delayed()
  await new Promise<void>((resolve) => {
    scheduleDaylightTask(() => {
      turns.push('first')
      setTimeout(() => turns.push('input'), 0)
      scheduleDaylightTask(() => {
        turns.push('second')
        resolve()
      })
      scheduleDaylightTask(() => turns.push('cancelled'))()
    })
  })
  await new Promise<void>((resolve) => setTimeout(resolve, 15))
  expect(turns).toEqual(['first', 'input', 'second'])
})
