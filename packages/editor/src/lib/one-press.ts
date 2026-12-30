import { watchPressEvents } from './held-press'

/**
 * One press does one thing, however often it is told of: the mesh under it, the floor and the
 * browser each say that it was let go or clicked.
 */
export function onePress() {
  let press: object = {}
  let answered: object | null = null
  let pointer: number | undefined
  let lost = false
  const interrupt = () => {
    if (pointer !== undefined) lost = true
    pointer = undefined
  }
  return {
    interrupt,
    get lost() {
      return lost
    },
    /** A mesh and the page can report the same press. Only a fresh primary press recovers it. */
    watch(navigating: (event: PointerEvent) => boolean, pressed?: (event: PointerEvent) => void) {
      return watchPressEvents(
        ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'blur'],
        (native) => {
          const event = native as PointerEvent
          if (event.type === 'pointerdown') {
            lost =
              (pointer !== undefined && event.pointerId !== pointer) ||
              (event.pointerType === 'touch' && event.isPrimary === false) ||
              event.button > 0 ||
              navigating(event)
            pointer = lost ? undefined : event.pointerId
            press = event
            pressed?.(event)
          } else if (event.type === 'pointermove' && !navigating(event)) return
          else if (event.type === 'pointerup' && !navigating(event)) {
            if (event.pointerId === pointer) pointer = undefined
          } else interrupt()
        },
      )
    },
    down(event: object) {
      press = event
    },
    isAnswered: () => lost || answered === press,
    answer() {
      answered = press
    },
  }
}
