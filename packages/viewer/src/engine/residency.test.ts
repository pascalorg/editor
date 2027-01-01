import { expect, test } from 'bun:test'
import { FrameWorkBudget } from './frame-work-budget'
import { createLease, Residency } from './residency'
import type { ViewRequest } from './stream-contracts'

const epoch = { epoch: 'doc', sequence: 1, generation: 2 }
const view: ViewRequest = {
  epoch,
  moving: true,
  deadline: 100,
  viewport: { width: 800, height: 600, dpr: 1 },
  projection: 'perspective',
  viewMatrix: [],
  projectionMatrix: [],
  clipping: [0.1, 1000],
  pass: 'beauty',
  capture: false,
}
const mib = 1024 * 1024

test('dispatch, uploads and inline producers share the moving deadline and idle byte ledger', () => {
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  const { signal } = new AbortController()
  const order: number[] = []
  budget.enqueue(epoch, 2, 1, mib, signal, () => order.push(2))
  budget.enqueue(epoch, 0, 1, mib, signal, () => {
    order.push(0)
    now += 1.5
  })
  budget.beginFrame(view).drain()
  expect(order).toEqual([0])
  expect(budget.remainingMs).toBe(0.5)
  expect(budget.remainingBytes).toBe(mib)
  expect(budget.tryStart('walls', 0, mib)).toBe(true)
  expect(budget.tryStart('terrain', 0, 1)).toBe(false)
  now += 0.5
  expect(budget.tryStart('walk')).toBe(false)
  budget.beginFrame({ ...view, moving: false }).drain()
  expect(order).toEqual([0, 2])
  expect(budget.remainingBytes).toBe(7 * mib)
  expect(budget.remainingMs).toBe(4)
})

test('an oversized upload consumes an isolated frame, aborted and stale jobs cannot resume', () => {
  const budget = new FrameWorkBudget(() => 0)
  const seen: string[] = []
  const controller = new AbortController()
  budget.enqueue(epoch, 0, 0, 0, controller.signal, () => seen.push('cancelled'))
  controller.abort()
  const { signal } = new AbortController()
  budget.enqueue({ ...epoch, sequence: 0 }, 0, 0, 0, signal, () => seen.push('stale'))
  budget.enqueue(epoch, 1, 6, 9 * mib, signal, () => seen.push('large'))
  budget.enqueue(epoch, 1, 0, 1, signal, () => seen.push('next'))
  budget.beginFrame(view).drain()
  expect(seen).toEqual(['large'])
  expect(budget.debtBytes).toBe(7 * mib)
  expect(budget.pending).toBe(1)
  budget.beginFrame(view).drain()
  expect(seen).toEqual(['large', 'next'])
  budget.dispose()
  expect(budget.tryStart('after-disposal')).toBe(false)
})

test('a producer re-enqueuing itself cannot trap a frame', () => {
  const budget = new FrameWorkBudget(() => 0)
  const { signal } = new AbortController()
  let calls = 0
  const slice = () => {
    calls++
    budget.enqueue(epoch, 0, 0, 0, signal, slice)
  }
  budget.enqueue(epoch, 0, 0, 0, signal, slice)
  budget.beginFrame(view).drain()
  expect(calls).toBe(1)
  expect(budget.pending).toBe(1)
  budget.dispose()
  expect(budget.pending).toBe(0)
})

test('a document change cancels pending pins and late completion cannot revive them', async () => {
  const residency = new Residency(epoch)
  let releases = 0
  const source = createLease(epoch.generation, () => releases++)
  residency.register({ claimResidency: () => source })
  const lease = residency.claimResidency(view, [1])
  expect(residency.stats.pending).toBe(1)
  residency.setEpoch({ ...epoch, sequence: 2 })
  source.resolve()
  await expect(lease.ready).rejects.toMatchObject({ name: 'AbortError' })
  expect(lease.isReady).toBe(false)
  lease.release()
  lease.cancel()
  expect(releases).toBe(1)
  expect(residency.stats.active).toBe(0)
  expect(residency.claimResidency(view, [1]).signal.aborted).toBe(true)
})

test('a later mode and Escape both cancel a pending handoff without acquiring Walk support for Drone', async () => {
  const residency = new Residency(epoch)
  const controller = new AbortController()
  const walk = createLease(epoch.generation)
  let supports = 0
  residency.register({
    prepareMode(mode) {
      if (mode === 'walk') return walk
      const lease = createLease(epoch.generation)
      lease.resolve()
      return lease
    },
    acquireSupport() {
      supports++
      return walk
    },
  })
  const pending = residency.prepareMode('walk', view, epoch, controller.signal)
  const drone = await residency.prepareMode('drone', view, epoch, controller.signal)
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(drone.isReady).toBe(true)
  expect(walk.signal.aborted).toBe(true)
  expect(supports).toBe(0)
  controller.abort()
  expect(drone.signal.aborted).toBe(true)
  expect(residency.stats.active).toBe(0)
  residency.dispose()
})

test('missing support, a stalled producer and disposal never report a usable lease', async () => {
  const residency = new Residency(epoch, 5)
  const box = { min: [0, 0, 0], max: [1, 1, 1] } as const
  await expect(residency.acquireSupport(box, epoch).ready).rejects.toThrow('No residency producer')
  let releases = 0
  residency.register({ acquireSupport: () => createLease(epoch.generation, () => releases++) })
  const held = residency.acquireSupport(box, epoch)
  await expect(held.ready).rejects.toThrow('timed out')
  const next = residency.acquireSupport(box, epoch)
  residency.dispose()
  await expect(next.ready).rejects.toMatchObject({ name: 'AbortError' })
  expect(releases).toBe(2)
  expect(residency.stats.active).toBe(0)
})

test('unregistering a producer releases its active and pending pins without disturbing other owners', async () => {
  const residency = new Residency(epoch)
  const page = createLease(epoch.generation)
  page.resolve()
  const stop = residency.register({ claimResidency: () => page })
  const held = residency.claimResidency(view, [1])
  const support = createLease(epoch.generation)
  const stopSupport = residency.register({ acquireSupport: () => support })
  const pending = residency.acquireSupport({ min: [0, 0, 0], max: [1, 1, 1] }, epoch)
  stop()
  expect(held.signal.aborted).toBe(true)
  expect(page.signal.aborted).toBe(true)
  expect(pending.signal.aborted).toBe(false)
  stopSupport()
  await expect(pending.ready).rejects.toMatchObject({ name: 'AbortError' })
  expect(residency.stats.active).toBe(0)
  residency.dispose()
})

test('an overdue producer can take the next free turn without extending the view deadline', () => {
  let now = 0
  const budget = new FrameWorkBudget(() => now)
  budget.beginFrame(view)
  now = 3
  expect(budget.tryStart('walk')).toBe(false)
  budget.beginFrame({ ...view, deadline: 7 })
  now = 6
  expect(budget.tryStart('walk')).toBe(true)
  expect(budget.remainingMs).toBe(1)
  now = 7
  expect(budget.tryStart('walk')).toBe(false)
})

test('a bulk queue is bounded per drain, promotes old work, and skips cancelled heads', () => {
  const budget = new FrameWorkBudget(() => 0)
  const controller = new AbortController()
  const { signal } = controller
  let calls = 0
  let old = false
  budget.enqueue(epoch, 2, 0, 0, signal, () => {
    old = true
  })
  const skip = new AbortController()
  budget.enqueue(epoch, 0, 0, 0, signal, () => {
    calls++
    skip.abort()
  })
  budget.enqueue(epoch, 1, 0, 0, skip.signal, () => {
    throw new Error('cancelled head ran')
  })
  for (let i = 0; i < 5000; i++) budget.enqueue(epoch, 0, 0, 0, signal, () => calls++)
  budget.beginFrame(view).drain()
  expect(calls).toBe(256)
  expect(old).toBe(false)
  for (let i = 1; i < 16; i++) budget.beginFrame(view).drain()
  expect(old).toBe(true)
  expect(budget.pending).toBeGreaterThan(0)
  controller.abort()
  expect(budget.pending).toBe(0)
})

test('floor windows release departed pages while preserving atria, other buildings and independent pins', () => {
  const residency = new Residency(epoch)
  const releases: number[] = []
  residency.register({
    claimResidency(_, handles) {
      const pin = createLease(epoch.generation, () => releases.push(Number(handles[0])))
      if (handles[0] !== 41) pin.resolve()
      return pin
    },
  })
  const capture = residency.claimResidency(view, [7])
  expect(residency.floorPriority('tower', 0)).toBe(1)
  residency.setActiveFloorWindow('tower', 0, 4)
  const lobby = residency.pinFloorPages(view, [41])
  residency.setActiveFloorWindow('tower', 0, 4)
  expect(lobby?.signal.aborted).toBe(false)
  residency.setActiveFloorWindow('tower', 68, 4)
  expect(lobby?.signal.aborted).toBe(true)
  expect(residency.floorPriority('tower', 0)).toBe(2)
  expect(residency.floorPriority('tower', 0, true)).toBe(0)
  expect(residency.floorPriority('next', 68)).toBe(1)
  for (const height of [64, 68, 72]) expect(residency.floorPriority('tower', height)).toBe(0)
  const arrival = residency.pinFloorPages(view, [51])
  expect(arrival?.isReady).toBe(true)
  residency.clearActiveFloorWindow()
  expect(capture.isReady).toBe(true)
  expect(releases).toEqual([41, 51])
  residency.setActiveFloorWindow('tower', 12, 4)
  residency.pinFloorPages(view, [52])
  residency.setEpoch({ ...epoch, sequence: 2 })
  expect(residency.floorPriority('tower', 12)).toBe(1)
  expect(releases).toEqual([41, 51, 52, 7])
  residency.dispose()
})

test('Walk floor and 45 m neighbourhood lead the transition ring and cold upper levels', () => {
  const residency = new Residency(epoch)
  const budget = new FrameWorkBudget(() => 0)
  const buildingId = 'hotel'
  residency.setActiveFloorWindow(buildingId, 68, 4)
  const order: string[] = []
  for (const [id, metres, floor] of [
    ['roof', 90, 110],
    ['other building', 70, 68],
    ['transition', 60, 10],
    ['entry', 45, 0],
    ['next landing', 95, 72],
  ] as const) {
    const priority = residency.batchPriority(metres ** 2, {
      buildingId: id === 'other building' ? 'office' : buildingId,
      baseY: floor,
    })
    budget.enqueue(epoch, priority, 0, 0, residency.signal, () => order.push(id))
  }
  budget.beginFrame(view).drain()
  expect(order).toEqual(['entry', 'next landing', 'transition', 'roof', 'other building'])
  expect(residency.batchPriority(45 ** 2 + 1)).toBe(1)
  expect(residency.batchPriority(60 ** 2 + 1)).toBe(2)
  residency.clearActiveFloorWindow()
  expect(residency.batchPriority(95 ** 2, { buildingId, baseY: 72 })).toBe(2)
  residency.dispose()
})
