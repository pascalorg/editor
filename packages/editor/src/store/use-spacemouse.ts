'use client'

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { SpaceMouseStatus } from '../lib/spacemouse-session'

type SpaceMouseState = {
  /**
   * Off until asked for: on a hosted page the browser asks permission before a
   * site may reach a service on this computer.
   */
  enabled: boolean
  /** Null while no view is connected. */
  status: SpaceMouseStatus | null
  setEnabled: (enabled: boolean) => void
  setStatus: (status: SpaceMouseStatus | null) => void
}

/** SpaceMouse navigation, kept per browser. */
const useSpaceMouse = create<SpaceMouseState>()(
  persist(
    (set) => ({
      enabled: false,
      status: null,
      setEnabled: (enabled) => set({ enabled }),
      setStatus: (status) => set({ status }),
    }),
    {
      name: 'pascal-spacemouse',
      partialize: (state) => ({ enabled: state.enabled }) as SpaceMouseState,
    },
  ),
)

export default useSpaceMouse
