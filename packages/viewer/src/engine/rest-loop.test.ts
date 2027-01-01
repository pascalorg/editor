import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
import { RestLoop } from './rest-loop'

const globals = globalThis as { document?: { hidden: boolean } }
const realDocument = globals.document
let now = 0

beforeEach(() => {
  now = 0
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
  if (realDocument) globals.document = realDocument
  else delete globals.document
})

const advance = (ms: number) => {
  now += ms
  jest.advanceTimersByTime(ms)
}

test('work steps only while the loop rests, until it wants no more', () => {
  const loop = new RestLoop(() => now)
  let left = 3
  const deltas: number[] = []
  loop.add((delta) => {
    deltas.push(delta)
    return --left > 0
  })
  advance(100)
  expect(deltas).toEqual([])
  loop.start()
  for (let i = 0; i < 20; i++) advance(4)
  // Measured from rest, not from when the work was added.
  expect(deltas).toEqual([0.004, 0.004, 0.004])
  // Nothing polls a finished loop.
  expect(jest.getTimerCount()).toBe(0)
})

test('a frame stops the steps, and the next rest takes them up again', () => {
  const loop = new RestLoop(() => now)
  let steps = 0
  loop.add(() => {
    steps++
    return true
  })
  loop.start()
  advance(4)
  loop.stop()
  advance(100)
  expect(steps).toBe(1)
  loop.start()
  advance(4)
  expect(steps).toBe(2)
  loop.stop()
})

test('work that asks for a frame from within its step is not stepped again', () => {
  const loop = new RestLoop(() => now)
  let steps = 0
  loop.add(() => {
    steps++
    loop.stop()
    return true
  })
  loop.start()
  advance(100)
  expect(steps).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
})

test('work added at rest starts, and removed work ends', () => {
  const loop = new RestLoop(() => now)
  loop.start()
  advance(50)
  let steps = 0
  const remove = loop.add(() => {
    steps++
    return true
  })
  advance(4)
  expect(steps).toBe(1)
  remove()
  advance(50)
  expect(steps).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
})

test('a hidden page bakes nothing', () => {
  const loop = new RestLoop(() => now)
  let steps = 0
  loop.add(() => {
    steps++
    return true
  })
  globals.document = { hidden: true }
  loop.start()
  advance(100)
  expect(steps).toBe(0)
  expect(jest.getTimerCount()).toBe(0)
})

test('work that throws is dropped, and the rest goes on', () => {
  const report = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const loop = new RestLoop(() => now)
    let steps = 0
    loop.add(() => {
      throw new Error('lost')
    })
    loop.add(() => ++steps < 3)
    loop.start()
    for (let i = 0; i < 10; i++) advance(4)
    expect(steps).toBe(3)
    expect(report).toHaveBeenCalledTimes(1)
  } finally {
    report.mockRestore()
  }
})
