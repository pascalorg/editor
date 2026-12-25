import { useViewer } from '@pascal-app/viewer'
import type { Press, PressEvent } from './press'

/** A browser sends the click right after the release; past this none is coming. */
const CLICK_COMES_WITHIN = 300

/**
 * Take the one click that belongs to the press a gesture ended with. The next press is a new
 * gesture and keeps its click, and so do the keyboard and any other pointer.
 */
function swallowClick(held: boolean, pointer?: number, onRelease?: () => void) {
  const target = window
  let timer: ReturnType<typeof setTimeout> | undefined
  const disarm = () => {
    clearTimeout(timer)
    target.removeEventListener('click', swallow, { capture: true })
    target.removeEventListener('pointerdown', disarm, { capture: true })
    target.removeEventListener('pointerup', release, { capture: true })
  }
  const swallow = (event: Event) => {
    const { pointerId, detail } = event as Partial<PointerEvent>
    if (detail === 0 && pointerId !== undefined && pointerId < 0) return
    if (pointer !== undefined && pointerId !== undefined && pointerId !== pointer) return
    event.stopPropagation()
    event.preventDefault()
    disarm()
  }
  const release = () => {
    onRelease?.()
    timer = setTimeout(disarm, CLICK_COMES_WITHIN)
  }
  target.addEventListener('click', swallow, { capture: true })
  target.addEventListener('pointerdown', disarm, { capture: true })
  if (held) target.addEventListener('pointerup', release, { capture: true, once: true })
  else release()
}

/**
 * Keep the click a browser sends after a release that ended a gesture from selecting anything.
 * `event` is the pointer event it ended in; null, or nothing from a plugin, when it is not known.
 */
export function swallowNextClick(event: (PressEvent & { type?: string }) | null = null) {
  const { type, pointerId } = (event?.nativeEvent ?? event ?? {}) as Partial<PointerEvent>
  swallowClick(type === 'pointerdown', pointerId)
}

/**
 * For a drag cancelled from the keyboard: the button is still down, and the click comes only once
 * it is let go, however long that takes.
 *
 * The 3D canvas makes its own click from the release itself, before the browser's: the release
 * counts as the drag's too, so whatever it lands on is neither selected nor picked up.
 */
export function swallowReleaseClick(press: Press | null = null) {
  swallowClick(true, press?.pointerId, () => {
    const viewer = useViewer.getState()
    if (viewer.inputDragging) return
    viewer.setInputDragging(true)
    setTimeout(() => useViewer.getState().setInputDragging(false), 0)
  })
}
