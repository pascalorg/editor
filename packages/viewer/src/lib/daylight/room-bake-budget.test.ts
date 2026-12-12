// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, spyOn, test } from 'bun:test'
import { RoomBakeBudget, RoomFaceBudget } from './room-bake-budget'

test('late CPU frames defer work; a slow capture earns its budget back on clean frames', async () => {
  const budget = new RoomBakeBudget()
  budget.beginFrame(10)
  expect(budget.canSubmit(30)).toBe(false)
  budget.beginFrame(40)
  expect(budget.canSubmit(41)).toBe(true)
  let release!: () => void
  budget.charge(
    20,
    new Promise<void>((resolve) => {
      release = resolve
    }),
  )
  budget.beginFrame(100) // GPU/CPU overran the 33 ms frame interval
  for (let i = 1; i <= 8; i++) {
    budget.beginFrame(100 + i * 16)
    expect(budget.canSubmit(101 + i * 16)).toBe(false)
  }
  for (let i = 9; i <= 20; i++) budget.beginFrame(100 + i * 16)
  expect(budget.canSubmit(421)).toBe(false)
  release()
  await Promise.resolve()
  expect(budget.canSubmit(421)).toBe(true)
})

test('both measured cold compiles recover within five clean 30 FPS frames', () => {
  for (const stall of [1748, 18670]) {
    const budget = new RoomBakeBudget()
    budget.beginFrame(1)
    budget.charge(stall)
    const resumed = 1 + stall
    budget.beginFrame(resumed)
    expect(budget.canSubmit(resumed)).toBe(false)
    for (let frame = 1; frame <= 5; frame++) {
      const now = resumed + frame * (1000 / 30)
      budget.beginFrame(now)
      expect(budget.canSubmit(now)).toBe(frame === 5)
    }
  }
})

test('in-budget capture makes progress on consecutive 33.4 ms frames', () => {
  const budget = new RoomBakeBudget()
  for (let frame = 1; frame <= 8; frame++) {
    const now = frame * 33.4
    budget.beginFrame(now)
    expect(budget.canSubmit(now)).toBe(true)
    budget.charge(1)
    expect(budget.canSubmit(now)).toBe(false)
  }
})

test('a late object yields the rest of the sorted face and resumes without duplicate draws', () => {
  const budget = new RoomFaceBudget()
  let now = 50
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const slices: number[][] = []
    do {
      budget.begin()
      now += 20 // Scene projection can exceed the entire draw budget.
      const submitted: number[] = []
      for (let i = 0; i < 5; i++) {
        if (!budget.admit()) continue
        submitted.push(i)
        now += 4
      }
      budget.finish()
      slices.push(submitted)
    } while (budget.pending && slices.length < 6)
    expect(slices).toEqual([[0, 1], [2, 3], [4]])
    budget.begin()
    expect(budget.admit()).toBe(true)
  } finally {
    clock.mockRestore()
  }
})

test('a cold shader yields even when the CPU clock has barely advanced', () => {
  const budget = new RoomFaceBudget()
  budget.begin(40)
  expect(budget.admit(40)).toBe(true)
  expect(budget.admit(42)).toBe(false)
  budget.finish()
  expect(budget.pending).toBe(true)
  budget.begin(42)
  expect(budget.admit(42)).toBe(false)
  expect(budget.admit(42)).toBe(true)
  budget.finish()
  expect(budget.pending).toBe(false)
})

test('warm face slices within five milliseconds need no recovery frame', () => {
  const budget = new RoomBakeBudget()
  budget.beginFrame(1)
  budget.charge(4.5)
  budget.beginFrame(34.4)
  expect(budget.canSubmit(35)).toBe(true)
})
