import { type AnyNodeId, useInteractive } from '@pascal-app/core'

const DOOR = 'door_swing' as AnyNodeId
const FRAMES = 32

/** What the store goes through in a run of 520 ms at 60 Hz. Gives what `draw` gave on each frame. */
export function swingDoor<T>(draw: () => T, eachFrame = () => {}): T[] {
  const store = useInteractive.getState()
  const run = { field: 'swingAngle', from: 0, to: 1.5, durationMs: 520, persist: false } as const
  store.startDoorAnimation(DOOR, { ...run, startedAt: null })
  const drawn = Array.from({ length: FRAMES }, (_, i) => {
    if (i === 0) store.startDoorAnimation(DOOR, { ...run, startedAt: 0 })
    store.setDoorOpenState(DOOR, { swingAngle: (i / FRAMES) * run.to })
    eachFrame()
    return draw()
  })
  store.setDoorOpenState(DOOR, { swingAngle: run.to })
  store.cancelDoorAnimation(DOOR)
  store.setDoorOpenState(DOOR, { swingAngle: run.to })
  return drawn
}
