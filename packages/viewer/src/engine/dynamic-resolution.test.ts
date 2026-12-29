import { expect, test } from 'bun:test'
import { DynamicResolutionController, isDrsDisabled } from './dynamic-resolution'

function display(requested = 2, maximum = 2) {
  const drs = new DynamicResolutionController()
  drs.setDisplay(requested, maximum, 0)
  return drs
}

function run(drs: DynamicResolutionController, now: number, gpu?: number) {
  const dpr = drs.beginFrame(now, true)
  drs.recordDraw(now)
  if (gpu !== undefined) drs.recordGpu(gpu)
  return dpr
}

test('50 ms CPU frames never lower DPR without over-budget GPU measurements', () => {
  for (const gpu of [undefined, Number.NaN, 0, 8, 12]) {
    const drs = display()
    for (let now = 0; now <= 10_000; now += 50) {
      expect(run(drs, now, gpu)).toBe(2)
      expect(drs.telemetry.effectiveScale).toBe(1)
    }
    expect(drs.telemetry.stepCount).toBe(0)
    expect(drs.telemetry.gpuBound).toBe(false)
    expect(drs.telemetry.rcasStrength).toBe(0)
  }
})

test('warmup discards four seconds of GPU pressure at startup and after display changes', () => {
  const drs = display()
  for (const start of [0, 9000]) {
    expect(drs.setDisplay(2, 2, start)).toBe(2)
    for (let elapsed = 0; elapsed < 4000; elapsed += 50)
      expect(run(drs, start + elapsed, 24)).toBe(2)
    for (let i = 0; i < 5; i++) expect(run(drs, start + 4000 + i * 16, 24)).toBe(2)
    expect(run(drs, start + 4080, 24)).toBe(1.75)
  }
})

test('GPU motion steps at most twice a second and never below 1 DPR', () => {
  for (const [requested, cap, floor] of [
    [1, 1, 1],
    [1.1, 2, 1],
    [2, 1.5, 1.125],
    [2, 2, 1.5],
  ] as const) {
    const drs = display(requested, cap)
    let previous = drs.pixelRatio
    let last = -Infinity
    let steps = 0
    const lastDraw = 7500
    for (let now = 4000; now <= lastDraw; now += 35) {
      const current = run(drs, now, 22)
      if (previous === current) continue
      expect(now - last).toBeGreaterThanOrEqual(500)
      expect(current).toBeLessThan(previous)
      expect(current).toBeCloseTo(requested * drs.telemetry.effectiveScale)
      last = now
      previous = current
      steps++
    }
    expect(drs.telemetry.stepCount).toBe(steps)
    expect(previous).toBe(floor)
    expect(drs.beginFrame(lastDraw + 349, false)).toBe(previous)
    expect(drs.beginFrame(lastDraw + 350, false)).toBe(Math.min(requested, cap))
    expect(drs.telemetry.effectiveScale).toBe(1)
  }
})

test('GPU headroom recovers one rung at a time even with 50 ms CPU frames', () => {
  const drs = display()
  for (let now = 4000; now < 6500; now += 50) run(drs, now, 21)
  expect(drs.pixelRatio).toBe(1.5)
  for (let now = 6500; now < 8000; now += 50) expect(run(drs, now, 12 * 0.72)).toBe(1.5)
  // Four fast frames followed by a sample outside the recovery band never suffice.
  for (let i = 0; i < 20; i++) expect(run(drs, 8000 + i * 50, i % 5 === 4 ? 9 : 6)).toBe(1.5)
  const ratios = []
  let previous = -Infinity
  for (let now = 9000; now <= 11_000; now += 50) {
    const before = drs.pixelRatio
    if (run(drs, now, 6) === before) continue
    expect(now - previous).toBeGreaterThanOrEqual(500)
    previous = now
    ratios.push(drs.pixelRatio)
  }
  expect(ratios).toEqual([1.56, 1.75, 2])
  expect(drs.telemetry.rcasStrength).toBe(0)
})

test('an at-budget sample vetoes accumulated pressure as the cooldown expires', () => {
  const drs = display()
  for (let now = 4000; now <= 4650; now += 50) run(drs, now, 22)
  expect(drs.pixelRatio).toBe(1.75)
  expect(run(drs, 4700, 12)).toBe(1.75)
  expect(run(drs, 4750, 8)).toBe(1.75)
  expect(drs.telemetry.gpuBound).toBe(false)
})

test('isolated stalls, invalid GPU samples and long gaps leave the display alone', () => {
  const drs = display()
  let now = 0
  for (const delay of [4000, 16, 170, 16, 16, 16, 16, 16, 16, 16, 4000, 16, 16, 16]) {
    now += delay
    expect(run(drs, now, delay === 170 ? 200 : Number.NaN)).toBe(2)
  }
  expect(drs.telemetry.stepCount).toBe(0)
})

test('idle honors the last resize cooldown, hard bypass is immediate and clears pressure', () => {
  const drs = display()
  let now = 4000
  while (now < 5000 && run(drs, now, 22) === 2) now += 40
  expect(drs.pixelRatio).toBe(1.75)
  expect(drs.beginFrame(now + 350, false)).toBe(1.75)
  expect(drs.beginFrame(now + 500, false)).toBe(2)
  for (let i = 1; i <= 20; i++) run(drs, now + 500 + i * 40, 22)
  expect(drs.telemetry.active).toBe(true)
  expect(drs.beginFrame(now + 1310, true, true)).toBe(2)
  for (let i = 1; i <= 40; i++) {
    expect(drs.beginFrame(now + 1310 + i * 40, true, true)).toBe(2)
    drs.recordDraw(now + 1310 + i * 40)
    drs.recordGpu(25)
  }
  expect(run(drs, now + 3000)).toBe(2)
  expect(isDrsDisabled('?disable=ao,drs')).toBe(true)
  expect(isDrsDisabled('?drs=off')).toBe(true)
  expect(isDrsDisabled('?drs=0')).toBe(true)
  expect(isDrsDisabled('?perf=1')).toBe(false)
})

test('irregular overload survives a short frame, delayed GPU data cannot cross a resize', () => {
  const drs = display()
  let now = 4000
  run(drs, now, 22)
  const initial = drs.sampleEpoch
  for (let i = 1; i <= 20; i++) {
    now += 16
    run(drs, now, i % 4 === 0 ? 10 : 22)
  }
  expect(drs.pixelRatio).toBe(1.75)
  for (let i = 0; i < 80; i++) {
    now += 16
    run(drs, now)
    drs.recordGpu(22, initial)
  }
  expect(drs.pixelRatio).toBe(1.75)
  expect(drs.telemetry.gpuBound).toBe(false)
})

test('fractional display ratios keep native zoom above the physical floor', () => {
  const drs = display()
  expect(drs.setDisplay(1.25, 2, 0)).toBe(1.25)
  for (let i = 0; i < 50; i++) run(drs, 4000 + i * 40, 24)
  expect(drs.pixelRatio).toBe(1)
  expect(drs.beginFrame(6500, false)).toBe(1.25)
  expect(drs.setDisplay(0.9, 2, 6600)).toBe(1)
  expect(drs.setDisplay(0.5, 2, 6700)).toBe(1)
})

test('sparse timestamps and then a lost signal never enable a CPU fallback', () => {
  const drs = display()
  for (let i = 0; i < 120; i++) {
    expect(run(drs, 4000 + i * 50, i < 80 && i % 8 === 0 ? 6.4 : undefined)).toBe(2)
    expect(drs.telemetry.gpuBound).toBe(false)
  }
  const epoch = drs.sampleEpoch
  for (let i = 0; i < 30; i++) {
    expect(run(drs, 10_000 + i * 50)).toBe(2)
    drs.recordGpu(25, epoch, 9000)
  }
  expect(drs.telemetry.stepCount).toBe(0)
})

test('timed Retina motion stops at 75%, capture cancels sharpening and pressure immediately', () => {
  const drs = display()
  const steps = []
  for (let i = 0; i < 220; i++) {
    const before = drs.pixelRatio
    if (run(drs, 4000 + i * 16, 13.5) !== before) {
      steps.push(drs.telemetry.effectiveScale)
      const reading = drs.telemetry
      expect(reading.active && reading.displayDpr).toBe(2)
      expect(reading.gpuBound).toBe(true)
      expect(drs.telemetry.rcasStrength).toBeCloseTo([0.20833, 0.3095, 0.335][steps.length - 1]!)
    }
  }
  expect(steps).toEqual([0.875, 0.78, 0.75])
  const prior = drs.telemetry
  expect(prior.gpuBound).toBe(true)
  expect(drs.beginFrame(7520, true, true)).toBe(2)
  expect(drs.telemetry.rcasStrength).toBe(0)
  expect(drs.telemetry.gpuBound).toBe(false)
  expect(prior.gpuBound).toBe(true)
})

test('one long GPU sample cannot turn sustained CPU stalls into GPU pressure', () => {
  const drs = display()
  for (let i = 0; i < 60; i++) expect(run(drs, 4000 + i * 42, i === 15 ? 60 : 8)).toBe(2)
  expect(drs.telemetry.gpuBound).toBe(false)
})

test('a display cap above the physical floor still allows the full measured ladder', () => {
  const drs = display(3, 1.5)
  const ratios = []
  for (let i = 0; i < 160; i++) {
    const before = drs.pixelRatio
    if (run(drs, 4000 + i * 16, 20) === before) continue
    ratios.push(drs.pixelRatio)
    expect(drs.telemetry.effectiveScale).toBeCloseTo(drs.pixelRatio / 3)
    expect(drs.telemetry.rcasStrength).toBeCloseTo([0.20833, 0.3095, 0.335][ratios.length - 1]!)
  }
  expect(ratios).toEqual([1.3125, 1.17, 1.125])
  expect(drs.beginFrame(7100, false)).toBe(1.5)
})
