import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { create } from '@react-three/test-renderer'
import { shownMinutes, transitionTimeOfDay } from '../../lib/daylight/time-transition'
import useViewer from '../../store/use-viewer'
import { CYCLE_SPEED, DayNightCycle } from './day-night-cycle'

// The test renderer's teardown asks for it.
globalThis.cancelAnimationFrame ??= () => {}

const before = useViewer.getState()
const state = () => useViewer.getState()
beforeEach(() => {
  useViewer.setState({
    daylightSite: { northRotation: 0, lat: 48.86, lng: 2.35 },
    timeOfDay: 'golden',
    timeOfDayMinutes: 600,
    skyLive: false,
    dayNightCycle: false,
  })
})
afterEach(() => useViewer.setState(before, true))

async function mounted(run: (frames: (count: number, delta: number) => Promise<void>) => unknown) {
  const renderer = await create(<DayNightCycle />)
  try {
    await run((count, delta) => renderer.advanceFrames(count, delta))
  } finally {
    await renderer.unmount()
  }
}

describe('the day/night cycle', () => {
  test('runs a whole day in 72 s, across midnight, and only while it is on', async () => {
    expect((24 * 60) / CYCLE_SPEED).toBe(72)
    await mounted(async (frames) => {
      await frames(5, 0.05)
      expect(state().timeOfDayMinutes).toBe(600)
      state().toggleDayNightCycle()
      await frames(5, 0.05)
      expect(state().timeOfDayMinutes).toBeCloseTo(605, 6)
      useViewer.setState({ timeOfDayMinutes: 1439.5 })
      await frames(1, 0.05)
      expect(state().timeOfDayMinutes).toBeCloseTo(0.5, 6)
      state().toggleDayNightCycle()
      await frames(5, 0.05)
      expect(state().timeOfDayMinutes).toBeCloseTo(0.5, 6)
    })
  })

  test('starts where the sky stands, from a preset and from the live clock', async () => {
    await mounted(async (frames) => {
      useViewer.setState({ timeOfDayMinutes: null, dayNightCycle: true })
      const golden = shownMinutes()
      await frames(1, 0.05)
      expect(state().timeOfDayMinutes).toBeCloseTo(golden + 1, 6)

      // The live clock wins over a time that was set before it.
      useViewer.setState({ timeOfDayMinutes: 3, skyLive: true })
      const now = shownMinutes()
      await frames(1, 0.05)
      const apart = Math.abs(state().timeOfDayMinutes! - ((now + 1) % 1440))
      expect(Math.min(apart, 1440 - apart)).toBeLessThan(0.1)
      expect(state()).toMatchObject({ skyLive: false, dayNightCycle: true })
    })
  })

  test('comes back from a background tab where it was', async () => {
    await mounted(async (frames) => {
      state().setDayNightCycle(true)
      await frames(1, 60)
      expect(state().timeOfDayMinutes).toBeCloseTo(602, 6)
    })
  })

  test.each([
    ['a preset', () => state().setTimeOfDay('night')],
    ['the arc', () => state().setTimeOfDayMinutes(300)],
    ['the live clock', () => state().setSkyLive(true)],
  ])('hands the sky back to %s', (_, choose) => {
    state().setDayNightCycle(true)
    choose()
    expect(state().dayNightCycle).toBe(false)
  })

  test('takes the clock over from a preset that is still easing in', async () => {
    const pending = new Map<number, FrameRequestCallback>()
    const names = ['window', 'requestAnimationFrame', 'cancelAnimationFrame'] as const
    const own = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
    await mounted(async (frames) => {
      Object.assign(globalThis, {
        window: {},
        requestAnimationFrame: (step: FrameRequestCallback) => pending.set(1, step) && 1,
        cancelAnimationFrame: (id: number) => pending.delete(id),
      })
      try {
        transitionTimeOfDay('night')
        expect(pending.size).toBe(1)
        state().setDayNightCycle(true)
        expect(pending.size).toBe(0)
      } finally {
        for (const [name, descriptor] of own as [string, PropertyDescriptor | undefined][]) {
          if (descriptor) Object.defineProperty(globalThis, name, descriptor)
          else Reflect.deleteProperty(globalThis, name)
        }
      }
      await frames(1, 0.05)
      expect(state()).toMatchObject({ dayNightCycle: true, timeOfDayMinutes: 601 })
    })
  })

  test('is not kept for the next visit, nor is the time it had reached', () => {
    const saved = () =>
      (
        useViewer as unknown as { persist: { getOptions(): { partialize(s: object): object } } }
      ).persist
        .getOptions()
        .partialize(state()) as Record<string, unknown>
    expect(saved().timeOfDayMinutes).toBe(600)
    state().setDayNightCycle(true)
    expect(saved().timeOfDayMinutes).toBeNull()
    expect(saved()).not.toHaveProperty('dayNightCycle')
  })
})
