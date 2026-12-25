/** How long something may be held with nobody touching anything. */
export const INTERACTION_IDLE_MS = 60_000
const INPUT = ['pointermove', 'pointerdown', 'wheel', 'keydown', 'input'] as const

/**
 * Tells of every minute that passes without any input, until it is stopped: what is in hand by
 * then was left there. `hear` is for input that is no event of the page.
 */
export function watchIdle(onIdle: () => void): { hear: () => void; stop: () => void } {
  let heardAt = Date.now()
  const hear = () => {
    heardAt = Date.now()
  }
  let timer: ReturnType<typeof setTimeout>
  const wait = (left: number) => {
    timer = setTimeout(() => {
      const still = heardAt + INTERACTION_IDLE_MS - Date.now()
      if (still > 0) return wait(still)
      hear()
      wait(INTERACTION_IDLE_MS)
      onIdle()
    }, left)
  }
  wait(INTERACTION_IDLE_MS)
  for (const type of INPUT) window.addEventListener(type, hear, true)
  return {
    hear,
    stop: () => {
      clearTimeout(timer)
      for (const type of INPUT) window.removeEventListener(type, hear, true)
    },
  }
}
