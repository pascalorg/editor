import { useSyncExternalStore } from 'react'
import { onWalkthroughEvents } from '../../lib/walkthrough-events'

/** Whether the pointer is locked, as told by the walkthrough's controller. */
export const usePointerLocked = () =>
  useSyncExternalStore(
    (changed) => onWalkthroughEvents({ pointerlockchange: changed }),
    () => !!document.pointerLockElement,
    () => false,
  )
