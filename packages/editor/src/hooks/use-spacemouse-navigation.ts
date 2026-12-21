'use client'

import { useEffect, useRef } from 'react'
import { openSpaceMouseSession, type SpaceMouseView } from '../lib/spacemouse-session'
import useSpaceMouse from '../store/use-spacemouse'

/** Moves `view` with the SpaceMouse while `active` and the preference is on. */
export function useSpaceMouseNavigation(view: SpaceMouseView, active: boolean) {
  const enabled = useSpaceMouse((s) => s.enabled)
  const latestView = useRef(view)
  latestView.current = view
  const connected = enabled && active

  useEffect(() => {
    if (!connected) return
    const { setStatus } = useSpaceMouse.getState()
    const close = openSpaceMouseSession(
      {
        read: () => latestView.current.read(),
        begin: () => latestView.current.begin(),
        move: (motion) => latestView.current.move(motion),
        end: () => latestView.current.end(),
      },
      setStatus,
    )
    return () => {
      close()
      setStatus(null)
    }
  }, [connected])
}
