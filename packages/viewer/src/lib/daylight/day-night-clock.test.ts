import { expect, test } from 'bun:test'
import { CYCLE_SPEED, DayNightClock, MAX_SUN_STEP_S, SUN_STEP_S } from './day-night-clock'

/** Runs the clock for `seconds` and lists when it published, and what. */
function run(clock: DayNightClock, from: number, seconds: number, delta: number) {
  let shown = from
  const steps: { at: number; minutes: number }[] = []
  for (let frame = 1; frame <= Math.round(seconds / delta); frame++) {
    const minutes = clock.advance(shown, delta)
    if (minutes === null) continue
    shown = minutes
    steps.push({ at: frame * delta, minutes })
  }
  return steps
}

test('the clock runs with every frame and publishes a degree of sun at a time', () => {
  const clock = new DayNightClock()
  const steps = run(clock, 600, 6, 1 / 60)
  expect(clock.minutes).toBeCloseTo(600 + 6 * CYCLE_SPEED, 6)
  expect(steps.length).toBeGreaterThan(25)
  expect(steps.length).toBeLessThanOrEqual(6 / SUN_STEP_S + 1)
  for (const { at, minutes } of steps) expect(minutes).toBeCloseTo(600 + at * CYCLE_SPEED, 6)
})

test('slow frames publish further apart, but never further than the limit', () => {
  const gaps = (delta: number) => {
    const at = run(new DayNightClock(), 600, 12, delta).map((step) => step.at)
    return at.slice(1).map((time, i) => time - at[i]!)
  }
  for (const gap of gaps(0.1)) expect(gap).toBeCloseTo(0.4, 6)
  for (const gap of gaps(0.25)) expect(gap).toBeCloseTo(MAX_SUN_STEP_S, 6)
})

test('one long frame holds the next sun back once', () => {
  const clock = new DayNightClock()
  let shown = clock.advance(600, 0.01)!
  const next = (first: number) => {
    let held = first
    let minutes = clock.advance(shown, first)
    while (minutes === null) {
      held += 0.01
      minutes = clock.advance(shown, 0.01)
    }
    shown = minutes
    return held
  }
  expect(next(0.15)).toBeCloseTo(0.6, 1)
  expect(next(0.01)).toBeCloseTo(SUN_STEP_S, 1)
})

test('a time set from outside is taken over at once, and so is midnight', () => {
  const clock = new DayNightClock()
  run(clock, 600, 1.05, 1 / 60)
  expect(clock.advance(1439.9, 0.05)).toBeCloseTo(0.9, 6)
  expect(clock.stop()).toBeCloseTo(0.9, 6)
  expect(clock.minutes).toBeNull()
  expect(clock.stop()).toBeNull()
})
