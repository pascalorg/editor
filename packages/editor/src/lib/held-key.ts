import { acquireSceneInteraction } from '@pascal-app/core'
import { beginGesture, type GestureSpec } from './gesture-lifecycle'
import { isHistoryShortcut } from './history'
import { watchIdle } from './interaction-idle'

const MODIFIERS = new Set(['Alt', 'Control', 'Meta', 'Shift'])

/** The repeats of a key that was called off do nothing: it is dead until it is let go. */
function ignoreRepeats(key: string) {
  const hear = (event: KeyboardEvent) => {
    if (event.key !== key) return
    if (event.type === 'keydown' && event.repeat) {
      event.preventDefault()
      event.stopImmediatePropagation()
      return
    }
    // Pressed anew, its release went unheard.
    window.removeEventListener('keydown', hear, true)
    window.removeEventListener('keyup', hear, true)
  }
  window.addEventListener('keydown', hear, true)
  window.addEventListener('keyup', hear, true)
}

/**
 * One key held down is one act: its repeats are shown as they come, and `onRelease` writes them
 * once, when the key is let go or anything else but a modifier is pressed. Escape and undo call it
 * off, and the key does nothing more until it is pressed again. What others change waits until then.
 */
export function holdKey({
  key,
  onRelease,
  onCancel,
  ...context
}: Omit<GestureSpec, 'onCancel'> & {
  key: string
  onRelease: () => void
  onCancel: () => void
}): { release: () => void } {
  const stop = () => {
    window.removeEventListener('keydown', hear, true)
    window.removeEventListener('keyup', hear, true)
    window.removeEventListener('pointerdown', release, true)
    // Its release would not be heard. A field that loses the focus blurs too, and does not bubble.
    window.removeEventListener('blur', release)
    idle.stop()
  }
  const gesture = beginGesture({
    ...context,
    onCancel: () => {
      stop()
      letGo()
      ignoreRepeats(key)
      onCancel()
    },
  })
  const release = () => {
    stop()
    try {
      gesture.finish(onRelease)
    } finally {
      letGo()
    }
  }
  const hear = (event: KeyboardEvent) => {
    if (event.type === 'keyup') {
      // While Command is down a Mac tells of no other key coming up.
      if (event.key === key || event.key === 'Meta') release()
      return
    }
    if (event.key === key || MODIFIERS.has(event.key)) return
    if (event.key !== 'Escape' && !isHistoryShortcut(event)) return release()
    event.preventDefault()
    event.stopPropagation()
    gesture.cancel()
  }
  const letGo = acquireSceneInteraction()
  const idle = watchIdle(() => gesture.cancel())
  window.addEventListener('keydown', hear, true)
  window.addEventListener('keyup', hear, true)
  window.addEventListener('pointerdown', release, true)
  window.addEventListener('blur', release)
  return { release }
}
