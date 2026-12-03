// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { afterEach, expect, test } from 'bun:test'
import { scheduleDaylightTask } from './build-task'

const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'scheduler')
afterEach(() => {
  if (descriptor) Object.defineProperty(globalThis, 'scheduler', descriptor)
  else Reflect.deleteProperty(globalThis, 'scheduler')
})

test('postTask uses user-visible priority and cancellation aborts its signal', async () => {
  let options: { priority: string; signal: AbortSignal; delay: number } | undefined
  let run: (() => void) | undefined
  Object.defineProperty(globalThis, 'scheduler', {
    configurable: true,
    value: {
      postTask(callback: () => void, supplied: NonNullable<typeof options>) {
        run = callback
        options = supplied
        return Promise.resolve()
      },
    },
  })
  let calls = 0
  const cancel = scheduleDaylightTask(() => calls++, 100)
  expect(calls).toBe(0)
  expect(options!.priority).toBe('user-visible')
  expect(options!.delay).toBe(100)
  expect(options!.signal.aborted).toBe(false)
  run!()
  expect(calls).toBe(1)
  cancel()
  expect(options!.signal.aborted).toBe(true)
})

test('MessageChannel fallback yields between chunks and closes cancelled continuations', async () => {
  Object.defineProperty(globalThis, 'scheduler', { configurable: true, value: undefined })
  const turns: string[] = []
  await new Promise<void>((resolve) => {
    scheduleDaylightTask(() => {
      turns.push('first')
      queueMicrotask(() => turns.push('input opportunity'))
      scheduleDaylightTask(() => {
        turns.push('second')
        resolve()
      })
      const cancel = scheduleDaylightTask(() => turns.push('cancelled'))
      cancel()
    })
    queueMicrotask(() => turns.push('before task'))
    expect(turns).toEqual([])
  })
  expect(turns).toEqual(['before task', 'first', 'input opportunity', 'second'])
})

test('MessageChannel fallback cancels a delayed readiness check', async () => {
  Object.defineProperty(globalThis, 'scheduler', { configurable: true, value: undefined })
  let calls = 0
  const cancel = scheduleDaylightTask(() => calls++, 5)
  cancel()
  await new Promise<void>((resolve) => setTimeout(resolve, 15))
  expect(calls).toBe(0)
})

test('zero-delay postTask turns yield before another user-visible chunk is eligible', () => {
  const delays: number[] = []
  Object.defineProperty(globalThis, 'scheduler', {
    configurable: true,
    value: {
      postTask(_callback: () => void, options: { delay: number }) {
        delays.push(options.delay)
        return Promise.resolve()
      },
    },
  })
  scheduleDaylightTask(() => {})
  expect(delays).toEqual([1])
})

test('fallback gives queued input a timer turn between build chunks', async () => {
  Object.defineProperty(globalThis, 'scheduler', { configurable: true, value: undefined })
  const turns: string[] = []
  await new Promise<void>((resolve) => {
    scheduleDaylightTask(() => {
      turns.push('first')
      setTimeout(() => turns.push('input'), 0)
      scheduleDaylightTask(() => {
        turns.push('second')
        resolve()
      })
    })
  })
  expect(turns).toEqual(['first', 'input', 'second'])
})
