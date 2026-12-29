import { expect, test } from 'bun:test'
import {
  BUILD_WAKE_STALL_FRAMES,
  BUILD_WAKE_STALL_MS,
  createBuildQueueWake,
} from './build-queue-wake'
import { createFrameDemand, FRAME_SETTLE_MS, PENDING_WORK_STALL_MS } from './frame-demand'

/** An on-demand loop: `frame` returns whether the scheduler would draw at `now`. */
function loop(withWake: boolean) {
  const demand = createFrameDemand()
  const wake = createBuildQueueWake()
  let held = false
  return {
    demand,
    frame(now: number, pendingWork: number, drainable = pendingWork): boolean {
      if (!demand.wanted(now, pendingWork, held)) return false
      const next = withWake && wake.wanted(drainable, now)
      // Releasing a hold asks for the settle period, as the scheduler's own release does.
      if (held && !next) demand.request(now)
      held = next
      return true
    },
  }
}

test('a frame longer than the stall window does not rest the loop on queues still draining', () => {
  // The load observed live: 911 dirty builds, and frames of several seconds compiling pipelines
  // during which no build completes.
  const slowFrames = [0, 5_000, 16_200, 21_000]
  const bare = loop(false)
  bare.demand.request(0)
  expect(slowFrames.map((now) => bare.frame(now, 911))).toEqual([true, false, false, false])

  const woken = loop(true)
  woken.demand.request(0)
  expect(slowFrames.map((now) => woken.frame(now, 911))).toEqual([true, true, true, true])
})

test('a dirty queue drains to zero and the loop then settles to no frames at all', () => {
  const { demand, frame } = loop(true)
  demand.request(0)
  let now = 0
  let dirty = 911
  let drawn = 0
  // Three builds a frame, behind a pass that makes every frame 150 ms long.
  while (dirty > 0) {
    expect(frame(now, dirty)).toBe(true)
    dirty = Math.max(0, dirty - 3)
    drawn += 1
    now += 150
  }
  expect(drawn).toBe(Math.ceil(911 / 3))
  // The frame that sees the empty queue releases the hold; frames follow for the settle period.
  expect(frame(now, 0)).toBe(true)
  expect(frame(now + FRAME_SETTLE_MS - 1, 0)).toBe(true)
  const afterSettle = now + FRAME_SETTLE_MS
  const idle = Array.from({ length: 600 }, (_, i) => frame(afterSettle + i * 16, 0))
  expect(idle.filter(Boolean)).toEqual([])
})

test('marks no mounted system can drain never hold the loop', () => {
  const { demand, frame } = loop(true)
  demand.request(0)
  // 735 dirty nodes without a mounted renderer: pending for readiness, drainable by nothing.
  expect(frame(0, 735, 0)).toBe(true)
  expect(frame(FRAME_SETTLE_MS - 1, 735, 0)).toBe(true)
  expect(frame(PENDING_WORK_STALL_MS, 735, 0)).toBe(false)
})

test('a drainable count that never moves is released after both stall windows', () => {
  const wake = createBuildQueueWake()
  expect(wake.wanted(4, 0)).toBe(true)
  // Long frames: the frame window is still open however much time passed.
  for (let frame = 1; frame < BUILD_WAKE_STALL_FRAMES; frame++) {
    expect(wake.wanted(4, frame * 1_000)).toBe(true)
  }
  expect(wake.wanted(4, BUILD_WAKE_STALL_FRAMES * 1_000)).toBe(false)

  // Fast frames: the time window is still open however many frames ran.
  const fast = createBuildQueueWake()
  expect(fast.wanted(4, 0)).toBe(true)
  for (let frame = 1; frame <= BUILD_WAKE_STALL_FRAMES * 2; frame++) {
    expect(fast.wanted(4, frame * 16)).toBe(true)
  }
  expect(fast.wanted(4, BUILD_WAKE_STALL_MS)).toBe(false)
  // Progress reopens it.
  expect(fast.wanted(3, BUILD_WAKE_STALL_MS + 16)).toBe(true)
})
