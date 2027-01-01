import { toggleWalkthroughFullscreen } from '../../../lib/fullscreen'
import { isTypingTarget } from '../../../lib/typing-target'
import { onWalkthroughEvents } from '../../../lib/walkthrough-events'
import { takeWalkthroughKey } from '../../../lib/walkthrough-keys'
import { hud } from './driven-car'
import type { createDriverPointer } from './driver-pointer'

const REQUESTS = {
  KeyE: 'requestExitCar',
  KeyC: 'requestToggleCamera',
  KeyG: 'requestToggleAutoArrival',
  KeyL: 'requestToggleHeadlights',
  KeyR: 'requestToggleWipers',
} as const
const PEDALS = ['KeyW', 'ArrowUp', 'KeyS', 'ArrowDown', 'KeyA', 'ArrowLeft', 'KeyD', 'ArrowRight']
const HELD = new Set([...PEDALS, 'ShiftLeft', 'ShiftRight', 'Space'])

export type DrivingKeysOptions = {
  /** Where the keys that are held down are noted: pedals, steering, boost and handbrake. */
  held: Set<string>
  pointer: Pick<ReturnType<typeof createDriverPointer>, 'paused' | 'take' | 'toggle'>
  /** Something of the host lies over the scene, and the keys are its own. */
  covered: () => boolean
  /** The host holds the scene still: only Escape is heard. */
  paused: () => boolean
  /** A key of the drive: a gesture that the browser lets start the sound. */
  onGesture: () => void
  onLeave: () => void
}

/** The driver's keys. What is shown over the drive has the first say, as over a walk or a flight. */
export function listenToDrivingKeys(options: DrivingKeysOptions): () => void {
  const { held, pointer, covered, paused, onGesture, onLeave } = options
  const onKeyDown = (event: KeyboardEvent) => {
    if (takeWalkthroughKey(event) || covered()) return
    if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey) return
    const { code, repeat } = event
    const request = REQUESTS[code as keyof typeof REQUESTS]
    const own = ['Escape', 'KeyF', 'KeyP'].includes(code)
    if (!request && !HELD.has(code) && !own) return
    event.preventDefault()
    event.stopPropagation()
    if (code === 'Escape') return onLeave()
    if (paused()) return
    onGesture()
    if (!own && !repeat) pointer.take()
    if (code === 'KeyF') repeat || toggleWalkthroughFullscreen()
    else if (code === 'KeyP') repeat || pointer.toggle()
    else if (!request) pointer.paused || held.add(code)
    // Counted like the HUD's buttons, so that a press during the hand-over is not lost.
    else if (!repeat) hud()[request]()
  }
  return onWalkthroughEvents({ keydown: onKeyDown, keyup: ({ code }) => held.delete(code) })
}
