import { useSyncExternalStore } from 'react'

function subscribe(changed: () => void) {
  document.addEventListener('pointerlockchange', changed)
  return () => document.removeEventListener('pointerlockchange', changed)
}

export const usePointerLocked = () =>
  useSyncExternalStore(
    subscribe,
    () => !!document.pointerLockElement,
    () => false,
  )
