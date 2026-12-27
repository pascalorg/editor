import { useScene } from '@pascal-app/core'

export function subscribeWallBuildInteractions(
  target: EventTarget | null,
): (() => void) | undefined {
  if (!target) return
  const interrupt = () => useScene.getState().invalidateHydration()
  const events = ['pointerdown', 'pointermove', 'wheel']
  for (const event of events)
    target.addEventListener(event, interrupt, { capture: true, passive: true })
  return () => {
    for (const event of events) target.removeEventListener(event, interrupt, true)
  }
}
