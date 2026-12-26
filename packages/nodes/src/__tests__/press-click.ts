import { emitter } from '@pascal-app/core'

/** The pointer goes down: what is clicked from here on is of this press. */
export const pressDown = () => {
  const { Event: OfPage = Event } = window as unknown as { Event?: typeof Event }
  window.dispatchEvent(new OfPage('pointerdown'))
}

/** One press and what the canvas says of its click. */
export function click(says: string, event: unknown) {
  pressDown()
  emitter.emit(says as never, event as never)
}
