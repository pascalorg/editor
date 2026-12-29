/** Pixels a press may travel and still be a click. */
const CLICK_SLOP = 5

export type PointerLook = {
  canvas: HTMLCanvasElement
  /** The view is framed by the host and must not turn. */
  still: () => boolean
  /** Something lies over the scene, and the clicks are its own. */
  covered: () => boolean
  /** Pixels the pointer went, locked or dragged. */
  turn: (dx: number, dy: number) => void
  /** A press with the pointer locked. Whether it was used. */
  press: (event: MouseEvent) => boolean
}

/**
 * Looking around with the mouse. A click locks the pointer, but nobody has to: until then the view
 * turns by dragging, so a walker who was put on their feet by a key can look at once.
 */
export function listenToPointerLook({ canvas, still, covered, turn, press }: PointerLook) {
  let drag: { x: number; y: number; far: boolean } | null = null
  const locked = () => document.pointerLockElement === canvas
  const onCanvas = ({ target }: MouseEvent) =>
    target instanceof HTMLElement && canvas.contains(target)

  const onMouseMove = (event: MouseEvent) => {
    if (locked()) {
      if (!still()) turn(event.movementX, event.movementY)
      return
    }
    // Let go outside of the window, where nobody tells.
    if (!drag || !(event.buttons & 1)) return
    const [dx, dy] = [event.clientX - drag.x, event.clientY - drag.y]
    if (!drag.far && Math.hypot(dx, dy) < CLICK_SLOP) return
    drag = { x: event.clientX, y: event.clientY, far: true }
    if (!still()) turn(dx, dy)
  }
  const onMouseDown = (event: MouseEvent) => {
    drag = null
    if (event.button !== 0) return
    if (!locked()) {
      if (onCanvas(event) && !covered()) drag = { x: event.clientX, y: event.clientY, far: false }
      return
    }
    if (covered() || !press(event)) return
    event.preventDefault()
    event.stopPropagation()
  }
  const onClick = (event: MouseEvent) => {
    // The browser ends a drag with a click of its own.
    const dragged = drag?.far
    drag = null
    if (dragged || covered() || !onCanvas(event) || locked()) return
    // Browsers refuse for a moment after Esc.
    canvas.requestPointerLock?.()?.catch?.(() => {})
  }

  document.addEventListener('mousemove', onMouseMove)
  document.addEventListener('click', onClick)
  document.addEventListener('mousedown', onMouseDown, true)
  return () => {
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('click', onClick)
    document.removeEventListener('mousedown', onMouseDown, true)
  }
}
