import type { AnyNodeId } from '@pascal-app/core'
import { create } from 'zustand'

/** `prompt` is a whole action of its own, shown in place of "or click to verb label". */
export type WalkthroughInteract = { label: string; verb: string; prompt?: string } | null

/** A visible target beyond activation reach. Distance is camera-to-hit metres. */
export type WalkthroughSeenInteract = {
  kind: string
  label: string
  verb: string
  distance: number
} | null

export type WalkthroughElevatorFloorEntry = {
  id: AnyNodeId
  label: string
  name: string
  baseY: number
  isCurrent: boolean
  disabled: boolean
  serviceOnly: boolean
}

export type WalkthroughElevatorPickerState = {
  elevatorId: AnyNodeId
  elevatorName: string
  currentLevelId: AnyNodeId | null
  floors: WalkthroughElevatorFloorEntry[]
}

export type WalkthroughElevatorTeleportRequest = {
  elevatorId: AnyNodeId
  levelId: AnyNodeId
}

export type FirstPersonHudState = {
  floorLabel: string | null
  zoneLabel: string | null
  interact: WalkthroughInteract
  seenInteract: WalkthroughSeenInteract
  /** An in-reach target with a separate shutters action. */
  shuttersInView: boolean
  /** The controller supports explicitly closing the current target. */
  canClose: boolean
  elevatorPicker: WalkthroughElevatorPickerState | null
  pendingElevatorTeleport: WalkthroughElevatorTeleportRequest | null
  setHud: (
    hud: Partial<
      Pick<
        FirstPersonHudState,
        'floorLabel' | 'zoneLabel' | 'interact' | 'seenInteract' | 'shuttersInView' | 'canClose'
      >
    >,
  ) => void
  openElevatorPicker: (picker: WalkthroughElevatorPickerState) => void
  closeElevatorPicker: () => void
  requestElevatorTeleport: (elevatorId: AnyNodeId, levelId: AnyNodeId) => void
  clearElevatorTeleport: () => void
  reset: () => void
}

export const useFirstPersonHud = create<FirstPersonHudState>((set) => ({
  floorLabel: null,
  zoneLabel: null,
  interact: null,
  seenInteract: null,
  shuttersInView: false,
  canClose: false,
  elevatorPicker: null,
  pendingElevatorTeleport: null,
  setHud: (hud) =>
    set((state) => {
      const floorLabel = hud.floorLabel === undefined ? state.floorLabel : hud.floorLabel
      const zoneLabel = hud.zoneLabel === undefined ? state.zoneLabel : hud.zoneLabel
      const interact = hud.interact === undefined ? state.interact : hud.interact

      const seenInteract = hud.seenInteract === undefined ? state.seenInteract : hud.seenInteract

      const shuttersInView = hud.shuttersInView ?? state.shuttersInView
      const canClose = hud.canClose ?? state.canClose

      if (
        shuttersInView === state.shuttersInView &&
        canClose === state.canClose &&
        floorLabel === state.floorLabel &&
        zoneLabel === state.zoneLabel &&
        interact?.label === state.interact?.label &&
        interact?.verb === state.interact?.verb &&
        interact?.prompt === state.interact?.prompt &&
        seenInteract?.kind === state.seenInteract?.kind &&
        seenInteract?.label === state.seenInteract?.label &&
        seenInteract?.verb === state.seenInteract?.verb &&
        Math.round((seenInteract?.distance ?? 0) * 10) ===
          Math.round((state.seenInteract?.distance ?? 0) * 10)
      ) {
        return state
      }

      return { floorLabel, zoneLabel, interact, seenInteract, shuttersInView, canClose }
    }),
  openElevatorPicker: (picker) =>
    set({
      elevatorPicker: picker,
      interact: null,
      seenInteract: null,
      canClose: false,
      shuttersInView: false,
    }),
  closeElevatorPicker: () =>
    set((state) => (state.elevatorPicker === null ? state : { elevatorPicker: null })),
  requestElevatorTeleport: (elevatorId, levelId) =>
    set({
      elevatorPicker: null,
      pendingElevatorTeleport: { elevatorId, levelId },
    }),
  clearElevatorTeleport: () =>
    set((state) =>
      state.pendingElevatorTeleport === null ? state : { pendingElevatorTeleport: null },
    ),
  reset: () =>
    set((state) =>
      state.floorLabel === null &&
      state.zoneLabel === null &&
      state.interact === null &&
      state.seenInteract === null &&
      !state.shuttersInView &&
      !state.canClose &&
      state.elevatorPicker === null &&
      state.pendingElevatorTeleport === null
        ? state
        : {
            floorLabel: null,
            zoneLabel: null,
            interact: null,
            seenInteract: null,
            shuttersInView: false,
            canClose: false,
            elevatorPicker: null,
            pendingElevatorTeleport: null,
          },
    ),
}))
