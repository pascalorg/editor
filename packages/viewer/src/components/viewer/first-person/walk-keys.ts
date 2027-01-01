import { onWalkthroughEvents } from '../../../lib/walkthrough-events'
import type { MovementInput } from '../bvh-ecctrl'

type MovementKeyName = Exclude<keyof MovementInput, 'joystick'>

export const walkKeyboardMap: Array<{ name: MovementKeyName; keys: string[] }> = [
  { name: 'forward', keys: ['ArrowUp', 'KeyW'] },
  { name: 'backward', keys: ['ArrowDown', 'KeyS'] },
  { name: 'leftward', keys: ['ArrowLeft', 'KeyA'] },
  { name: 'rightward', keys: ['ArrowRight', 'KeyD'] },
  { name: 'jump', keys: ['Space'] },
  { name: 'run', keys: ['ShiftLeft', 'ShiftRight'] },
]
const nameOf = new Map(
  walkKeyboardMap.flatMap(({ name, keys }) => keys.map((key) => [key, name] as const)),
)

export function getMovementInputForKey(code: string, active: boolean): MovementInput | null {
  const name = nameOf.get(code)
  return name ? ({ [name]: active } as MovementInput) : null
}

let held = new Set<string>()
let stopWatching = () => {}

/**
 * The driver gets out with these keys down. The browser repeats only the last of them, or none, so
 * the walk would wait for each to be pressed again. Watched from here on: one that comes up while
 * nothing else listens must not keep the walker going. The handbrake is no jump.
 */
export function carryKeys(keys: Iterable<string>) {
  stopWatching()
  held = new Set([...keys].filter((code) => code !== 'Space'))
  if (!held.size) return
  const letGo = () => {
    held.clear()
    stopWatching()
  }
  const stop = onWalkthroughEvents({
    keyup({ code }) {
      if (held.delete(code) && !held.size) stopWatching()
    },
    end: letGo,
  })
  window.addEventListener('blur', letGo)
  stopWatching = () => {
    stop()
    window.removeEventListener('blur', letGo)
    stopWatching = () => {}
  }
}

/** What of them is still down. */
export const carriedMovement = (): MovementInput =>
  Object.assign({}, ...[...held].map((code) => getMovementInputForKey(code, true)))
