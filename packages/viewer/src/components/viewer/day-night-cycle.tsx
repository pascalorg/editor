'use client'

import { useFrame, useThree } from '@react-three/fiber'
import { useEffect } from 'react'
import { cancelTimeTransition, shownMinutes } from '../../lib/daylight/time-transition'
import useViewer from '../../store/use-viewer'

/** Minutes of sky per second: a whole day in 72 s. */
export const CYCLE_SPEED = 20

/** Runs the sun through whole days while the store's `dayNightCycle` is on. */
export function DayNightCycle() {
  const invalidate = useThree((state) => state.invalidate)
  const cycling = useViewer((state) => state.dayNightCycle)

  useEffect(
    () =>
      useViewer.subscribe((state, before) => {
        // Its next step would set the time, which stops the cycle.
        if (state.dayNightCycle && !before.dayNightCycle) cancelTimeTransition()
      }),
    [],
  )
  // Only a frame moves the sun, and the canvas renders on demand.
  useEffect(() => {
    if (cycling) invalidate()
  }, [cycling, invalidate])

  useFrame((_, delta) => {
    if (!useViewer.getState().dayNightCycle) return
    // A tab left in the background comes back where it was.
    const minutes = shownMinutes() + Math.min(delta, 0.1) * CYCLE_SPEED
    // Around the setters, which stop the cycle.
    useViewer.setState({ timeOfDayMinutes: minutes % 1440, skyLive: false })
    invalidate()
  })
  return null
}
