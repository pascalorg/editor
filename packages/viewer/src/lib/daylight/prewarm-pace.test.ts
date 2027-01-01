import { expect, test } from 'bun:test'
import { createPrewarmPace } from './prewarm-pace'

/** A pace whose frames come when `frame` is called, `ms` apart, and take `cost` of that. */
function setup() {
  const state = { idle: true, held: false, stopped: false }
  const waiting: ((time: number) => void)[] = []
  const steps: number[][] = []
  let time = 0
  let clock = 0
  const pace = createPrewarmPace({
    isIdle: () => state.idle,
    isHeld: () => state.held,
    isStopped: () => state.stopped,
    onWork: (...ms) => steps.push(ms),
    requestFrame: (callback) => waiting.push(callback),
    now: () => clock,
  })
  const frame = async (ms: number, count = 1, cost = 1) => {
    for (let i = 0; i < count; i++) {
      time += ms
      clock = time + cost
      for (const callback of waiting.splice(0)) callback(time)
      await Bun.sleep(3)
    }
  }
  /** Waits for a slice. Tells whether it was given one. */
  const ask = () => {
    const answer = { slice: null as boolean | null }
    void pace.nextFrame().then((slice) => {
      answer.slice = slice
    })
    return answer
  }
  const work = (ms: number) => {
    clock += ms
  }
  return { state, pace, frame, ask, steps, work }
}

test('at rest, each frame has its slice, however long it is', async () => {
  const { frame, ask } = setup()
  for (const ms of [8, 100]) {
    const answer = ask()
    await Bun.sleep(3)
    expect(answer.slice).toBeNull()
    await frame(ms)
    expect(answer.slice).toBe(true)
  }
})

test('under a moving view, heavy frames and a drag hold the work back', async () => {
  const { state, frame, ask } = setup()
  state.idle = false
  const answer = ask()
  // On time, but with little left of it.
  await frame(16.7, 10, 9)
  await frame(8.3, 10, 5)
  await frame(33, 10)
  expect(answer.slice).toBeNull()
  state.held = true
  await frame(8, 10)
  expect(answer.slice).toBeNull()
  state.held = false
  // One long frame among them starts the count again.
  await frame(30)
  await frame(16.7, 3)
  expect(answer.slice).toBeNull()
  await frame(16.7)
  expect(answer.slice).toBe(true)
})

test('after one long step, a moving view is left alone until it stops', async () => {
  const { state, frame, ask, work } = setup()
  state.idle = false
  const first = ask()
  await frame(8, 6)
  expect(first.slice).toBe(true)
  work(20)
  const answer = ask()
  await frame(8, 20)
  expect(answer.slice).toBeNull()
  state.idle = true
  await frame(8)
  expect(answer.slice).toBe(true)
  state.idle = false
  const next = ask()
  await frame(8, 6)
  expect(next.slice).toBe(true)
})

test('counts all the work of a frame, and not the wait for the driver', async () => {
  const { pace, frame, ask, steps, work } = setup()
  ask()
  await frame(16.7)
  work(1)
  await pace.step()
  work(1)
  let ready = () => {}
  const driver = pace.outside(new Promise<void>((resolve) => (ready = resolve)))
  work(500)
  ready()
  await driver
  work(4)
  ask()
  expect(steps.map((ms) => ms.map(Math.round))).toEqual([
    [1, 1],
    [1, 2],
    [4, 6],
  ])
})

test('a stop ends the wait', async () => {
  const { state, pace, ask } = setup()
  const answer = ask()
  await Bun.sleep(1)
  state.stopped = true
  pace.wake()
  await Bun.sleep(1)
  expect(answer.slice).toBe(false)
})

test('at rest, the slice grows with the frame, up to a limit', async () => {
  for (const [cost, slice] of [
    [1, 3],
    [200, 20],
    [475, 47.5],
    [3000, 50],
  ] as const) {
    const { pace, frame, ask, work } = setup()
    ask()
    await frame(16, 1, cost)
    // It goes on in the same task: what else the thread has to do would take the next frame first.
    work(slice - 0.1)
    expect(await pace.step()).toBe(true)
    work(0.2)
    let next: boolean | null = null
    void pace.step().then((given) => {
      next = given
    })
    await Bun.sleep(1)
    expect(next).toBeNull()
    await frame(16)
    expect(next!).toBe(true)
  }
})

test('a view that left its rest during the wait for the driver ends the slice', async () => {
  for (const idle of [true, false]) {
    const { state, pace, frame, ask } = setup()
    ask()
    await frame(16, 1, 400)
    await pace.outside(Promise.resolve())
    state.idle = idle
    await pace.outside(Promise.resolve())
    let next: boolean | null = null
    void pace.step().then((given) => {
      next = given
    })
    await Bun.sleep(1)
    expect(next).toBe(idle ? true : null)
  }
})
