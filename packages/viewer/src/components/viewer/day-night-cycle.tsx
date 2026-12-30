'use client'

import { flushSync, useFrame, useThree } from '@react-three/fiber'
import { useEffect } from 'react'
import { dayNightClock } from '../../lib/daylight/day-night-clock'
import { cancelTimeTransition, shownMinutes } from '../../lib/daylight/time-transition'
import useViewer from '../../store/use-viewer'

export { CYCLE_SPEED } from '../../lib/daylight/day-night-clock'

/** Runs the sun through whole days while the store's `dayNightCycle` is on. */
export function DayNightCycle() {
  const invalidate = useThree((state) => state.invalidate)
  const cycling = useViewer((state) => state.dayNightCycle)

  useEffect(() => {
    const unsubscribe = useViewer.subscribe((state, before) => {
      if (state.dayNightCycle === before.dayNightCycle) return
      // Its next step would set the time, which stops the cycle.
      if (state.dayNightCycle) return cancelTimeTransition()
      const minutes = dayNightClock.stop()
      const chosen =
        state.timeOfDayMinutes !== before.timeOfDayMinutes ||
        state.timeOfDay !== before.timeOfDay ||
        state.skyLive !== before.skyLive
      // Paused, the light catches up with the sky that is drawn.
      if (!chosen && minutes !== null) useViewer.setState({ timeOfDayMinutes: minutes })
    })
    return () => {
      unsubscribe()
      dayNightClock.stop()
    }
  }, [])
  // Only a frame moves the sun, and the canvas renders on demand.
  useEffect(() => {
    if (cycling) invalidate()
  }, [cycling, invalidate])

  useFrame((_, delta) => {
    if (!useViewer.getState().dayNightCycle) return
    const minutes = dayNightClock.advance(shownMinutes(), delta)
    // Around the setters, which stop the cycle. At once, and before the atmosphere's own frame: a
    // frame with the new time and the old light would draw every reflection twice.
    if (minutes !== null)
      flushSync(() => useViewer.setState({ timeOfDayMinutes: minutes, skyLive: false }))
    invalidate()
  }, -3)
  return null
}
