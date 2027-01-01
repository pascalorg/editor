'use client'

import { create } from 'zustand'
import type { MotionCommand } from '../procedural-items/motion-controller'
import type { Interactive } from '../schema/nodes/item'
import type { AnyNodeId } from '../schema/types'

// Runtime value for each control (matches discriminated union kinds)
export type ControlValue = boolean | number

export type ItemInteractiveState = {
  // Indexed by control position in asset.interactive.controls[]
  controlValues: ControlValue[]
}

export type DoorInteractiveState = {
  operationState?: number
  swingAngle?: number
}

export type DoorAnimationState = {
  field: keyof DoorInteractiveState
  from: number
  to: number
  startedAt: number | null
  durationMs: number
  persist: boolean
}

export type WindowInteractiveState = {
  shutterOpen?: number
  rollerShutterOpen?: number
  operationState?: number
}

export type WindowAnimationState = {
  field: keyof WindowInteractiveState
  from: number
  to: number
  startedAt: number | null
  durationMs: number
  persist: boolean
}

export type SkylightInteractiveState = {
  operationState?: number
}

export type SkylightAnimationState = {
  field: keyof SkylightInteractiveState
  from: number
  to: number
  startedAt: number | null
  durationMs: number
  persist: boolean
}

export type ElevatorPhase = 'idle' | 'closing' | 'moving' | 'opening' | 'open'

export type ElevatorInteractiveState = {
  currentLevelId: AnyNodeId | null
  targetLevelId: AnyNodeId | null
  carY: number
  doorOpen: number
  transitPrivacy?: number
  transitTargetLabel?: string | null
  phase: ElevatorPhase
  phaseStartedAt: number | null
  queue: AnyNodeId[]
  requestedStops: AnyNodeId[]
}

type InteractiveStore = {
  items: Record<AnyNodeId, ItemInteractiveState>
  doors: Record<AnyNodeId, DoorInteractiveState>
  doorAnimations: Record<AnyNodeId, DoorAnimationState>
  windows: Record<AnyNodeId, WindowInteractiveState>
  windowAnimations: Record<
    AnyNodeId,
    Partial<Record<keyof WindowInteractiveState, WindowAnimationState>>
  >
  skylights: Record<AnyNodeId, SkylightInteractiveState>
  skylightAnimations: Record<AnyNodeId, SkylightAnimationState>
  elevators: Record<AnyNodeId, ElevatorInteractiveState>
  procedural: Record<
    AnyNodeId,
    { parts: Record<string, boolean>; lightsOn: boolean; motionCommand?: MotionCommand }
  >
  /** On/off of kinds whose mechanism is one switch (`capabilities.mechanism`). */
  mechanisms: Record<AnyNodeId, boolean>
  mechanismParts: Record<`${AnyNodeId}:${string}`, boolean>
  /**
   * A viewer's on/off for kinds whose lighting is one switch kept on the node
   * (`capabilities.lighting`); absent, the node's saved state shows.
   */
  lights: Record<AnyNodeId, boolean>
  lampDefault: boolean
  lampItems: Record<AnyNodeId, number[]>
  setMechanism: (nodeId: AnyNodeId, on: boolean) => void
  removeMechanism: (nodeId: AnyNodeId) => void
  setMechanismPart: (nodeId: AnyNodeId, partId: string, on: boolean) => void
  removeMechanismPart: (nodeId: AnyNodeId, partId: string) => void
  removeMechanismParts: (nodeId: AnyNodeId) => void
  setLight: (nodeId: AnyNodeId, on: boolean) => void
  removeLight: (nodeId: AnyNodeId) => void
  setLampDefault: (on: boolean, resetOverrides?: boolean) => void
  initProcedural: (nodeId: AnyNodeId, partIds: string[], spinPartIds?: string[]) => void
  toggleProceduralPart: (nodeId: AnyNodeId, partId: string) => void
  setProceduralParts: (nodeId: AnyNodeId, partIds: string[], on: boolean) => void
  setProceduralLights: (nodeId: AnyNodeId, on: boolean) => void
  toggleProceduralLights: (nodeId: AnyNodeId) => void
  removeProcedural: (nodeId: AnyNodeId) => void

  /** Initialize a node's interactive state from its asset definition (idempotent) */
  initItem: (itemId: AnyNodeId, interactive: Interactive, nonLightToggleDefault?: boolean) => void
  toggleItemToggles: (itemId: AnyNodeId, interactive: Interactive) => void

  /** Set a single control value */
  setControlValue: (itemId: AnyNodeId, index: number, value: ControlValue) => void

  /** Remove a node's state (e.g. on unmount) */
  removeItem: (itemId: AnyNodeId) => void

  /** Set transient door open state without committing it to the scene node */
  setDoorOpenState: (doorId: AnyNodeId, value: DoorInteractiveState) => void

  /** Clear transient door open state */
  removeDoorOpenState: (doorId: AnyNodeId) => void

  /** Queue a door animation for the viewer frame loop */
  startDoorAnimation: (doorId: AnyNodeId, value: DoorAnimationState) => void

  /** Cancel a queued door animation */
  cancelDoorAnimation: (doorId: AnyNodeId) => void

  /** Set transient window open state without committing it to the scene node */
  setWindowOpenState: (windowId: AnyNodeId, value: WindowInteractiveState) => void

  /** Clear transient window open state */
  removeWindowOpenState: (windowId: AnyNodeId, field?: keyof WindowInteractiveState) => void

  /** Queue a window animation for the viewer frame loop */
  startWindowAnimation: (windowId: AnyNodeId, value: WindowAnimationState) => void

  /** Cancel a queued window animation */
  cancelWindowAnimation: (windowId: AnyNodeId, field?: keyof WindowInteractiveState) => void

  /** Set transient skylight open state without committing it to the scene node */
  setSkylightOpenState: (skylightId: AnyNodeId, value: SkylightInteractiveState) => void

  /** Clear transient skylight open state */
  removeSkylightOpenState: (skylightId: AnyNodeId) => void

  /** Queue a skylight animation for the viewer frame loop */
  startSkylightAnimation: (skylightId: AnyNodeId, value: SkylightAnimationState) => void

  /** Cancel a queued skylight animation */
  cancelSkylightAnimation: (skylightId: AnyNodeId) => void

  /** Initialize an elevator's runtime state from its default served level. */
  initElevator: (elevatorId: AnyNodeId, levelId: AnyNodeId, carY: number) => void

  /** Merge runtime elevator state. */
  setElevatorState: (elevatorId: AnyNodeId, value: Partial<ElevatorInteractiveState>) => void

  /** Remove elevator runtime state when its renderer unmounts. */
  removeElevator: (elevatorId: AnyNodeId) => void
}

/** What `useInteractive.getState()` returns; mechanism capabilities read it. */
export type InteractiveState = InteractiveStore

const defaultControlValue = (
  interactive: Interactive,
  index: number,
  lampDefault: boolean,
  nonLightToggleDefault: boolean,
): ControlValue => {
  const control = interactive.controls[index]
  if (!control) return false
  switch (control.kind) {
    case 'toggle':
      return (
        control.default ??
        (interactive.effects.some((effect) => effect.kind === 'light') &&
        index === interactive.controls.findIndex((entry) => entry.kind === 'toggle')
          ? lampDefault
          : nonLightToggleDefault)
      )
    case 'slider':
      return control.default ?? control.min
    case 'temperature':
      return control.default ?? control.min
  }
}

export const useInteractive = create<InteractiveStore>((set, get) => ({
  items: {},
  doors: {},
  doorAnimations: {},
  windows: {},
  windowAnimations: {},
  skylights: {},
  skylightAnimations: {},
  elevators: {},
  procedural: {},
  mechanisms: {},
  mechanismParts: {},
  lights: {},
  lampDefault: false,
  lampItems: {},
  setMechanism: (nodeId, on) =>
    set((state) =>
      state.mechanisms[nodeId] === on
        ? state
        : { mechanisms: { ...state.mechanisms, [nodeId]: on } },
    ),
  removeMechanism: (nodeId) => {
    get().removeMechanismParts(nodeId)
    set((state) => {
      if (!(nodeId in state.mechanisms)) return state
      const { [nodeId]: _, ...rest } = state.mechanisms
      return { mechanisms: rest }
    })
  },
  setMechanismPart: (nodeId, partId, on) =>
    set((state) => {
      const key = `${nodeId}:${partId}` as const
      return state.mechanismParts[key] === on
        ? state
        : { mechanismParts: { ...state.mechanismParts, [key]: on } }
    }),
  removeMechanismPart: (nodeId, partId) =>
    set((state) => {
      const key = `${nodeId}:${partId}` as const
      if (!(key in state.mechanismParts)) return state
      const { [key]: _, ...rest } = state.mechanismParts
      return { mechanismParts: rest }
    }),
  removeMechanismParts: (nodeId) =>
    set((state) => {
      const entries = Object.entries(state.mechanismParts)
      const remaining = entries.filter(([key]) => !key.startsWith(`${nodeId}:`))
      return remaining.length === entries.length
        ? state
        : { mechanismParts: Object.fromEntries(remaining) }
    }),
  setLight: (nodeId, on) =>
    set((state) =>
      state.lights[nodeId] === on ? state : { lights: { ...state.lights, [nodeId]: on } },
    ),
  removeLight: (nodeId) =>
    set((state) => {
      if (!(nodeId in state.lights)) return state
      const { [nodeId]: _, ...rest } = state.lights
      return { lights: rest }
    }),
  setLampDefault: (on, resetOverrides = false) =>
    set((state) => {
      if (state.lampDefault === on && !resetOverrides) return state
      const items = { ...state.items }
      for (const [id, indices] of Object.entries(state.lampItems)) {
        const item = items[id as AnyNodeId]
        if (!item) continue
        const controlValues = [...item.controlValues]
        for (const index of indices) controlValues[index] = on
        items[id as AnyNodeId] = { controlValues }
      }
      const procedural = { ...state.procedural }
      for (const [id, value] of Object.entries(procedural))
        procedural[id as AnyNodeId] = { ...value, lightsOn: on }
      // One-switch lights (`capabilities.lighting`) follow the default too: their viewer
      // switches give way, so each shows its saved state again.
      return { lampDefault: on, items, procedural, lights: {} }
    }),

  initProcedural: (nodeId, partIds, spinPartIds = []) =>
    set((state) => {
      const current = state.procedural[nodeId]
      const parts = Object.fromEntries(
        partIds.map((id) => [id, current?.parts[id] ?? spinPartIds.includes(id)]),
      )
      if (current && partIds.every((id) => id in current.parts)) return state
      return {
        procedural: {
          ...state.procedural,
          [nodeId]: {
            ...current,
            parts,
            lightsOn: current?.lightsOn ?? state.lampDefault,
          },
        },
      }
    }),

  toggleProceduralPart: (nodeId, partId) =>
    set((state) => ({
      procedural: {
        ...state.procedural,
        [nodeId]: {
          parts: {
            ...state.procedural[nodeId]?.parts,
            [partId]: !state.procedural[nodeId]?.parts[partId],
          },
          lightsOn: state.procedural[nodeId]?.lightsOn ?? state.lampDefault,
          motionCommand: {
            sequence: (state.procedural[nodeId]?.motionCommand?.sequence ?? 0) + 1,
            scope: { partId },
            target: !state.procedural[nodeId]?.parts[partId],
          },
        },
      },
    })),
  setProceduralParts: (nodeId, partIds, on) =>
    set((state) => ({
      procedural: {
        ...state.procedural,
        [nodeId]: {
          parts: {
            ...state.procedural[nodeId]?.parts,
            ...Object.fromEntries(partIds.map((id) => [id, on])),
          },
          lightsOn: state.procedural[nodeId]?.lightsOn ?? state.lampDefault,
          motionCommand: {
            sequence: (state.procedural[nodeId]?.motionCommand?.sequence ?? 0) + 1,
            scope: 'all',
            target: on,
          },
        },
      },
    })),
  setProceduralLights: (nodeId, on) =>
    set((state) => ({
      procedural: {
        ...state.procedural,
        [nodeId]: {
          ...state.procedural[nodeId],
          parts: state.procedural[nodeId]?.parts ?? {},
          lightsOn: on,
        },
      },
    })),
  toggleProceduralLights: (nodeId) =>
    get().setProceduralLights(nodeId, !(get().procedural[nodeId]?.lightsOn ?? get().lampDefault)),
  removeProcedural: (nodeId) =>
    set((state) => {
      const { [nodeId]: _, ...rest } = state.procedural
      return { procedural: rest }
    }),

  initItem: (itemId, interactive, nonLightToggleDefault = false) => {
    const { controls } = interactive
    if (controls.length === 0) return

    // Don't overwrite existing state (idempotent)
    if (get().items[itemId]) return

    set((state) => ({
      items: {
        ...state.items,
        [itemId]: {
          controlValues: controls.map((_, i) =>
            defaultControlValue(interactive, i, state.lampDefault, nonLightToggleDefault),
          ),
        },
      },
      lampItems:
        interactive.effects.some((effect) => effect.kind === 'light') &&
        controls.some((control) => control.kind === 'toggle')
          ? {
              ...state.lampItems,
              [itemId]: [controls.findIndex((control) => control.kind === 'toggle')],
            }
          : state.lampItems,
    }))
  },

  toggleItemToggles: (itemId, interactive) => {
    const indices = interactive.controls.flatMap((control, index) =>
      control.kind === 'toggle' ? [index] : [],
    )
    if (!indices.length) return
    set((state) => {
      const item = state.items[itemId]
      if (!item) return state
      const on = !indices.some((index) => Boolean(item.controlValues[index]))
      const controlValues = [...item.controlValues]
      for (const index of indices) controlValues[index] = on
      return { items: { ...state.items, [itemId]: { controlValues } } }
    })
  },

  setControlValue: (itemId, index, value) => {
    set((state) => {
      const item = state.items[itemId]
      if (!item) return state
      const next = [...item.controlValues]
      next[index] = value
      return { items: { ...state.items, [itemId]: { controlValues: next } } }
    })
  },

  removeItem: (itemId) => {
    set((state) => {
      const { [itemId]: _, ...rest } = state.items
      const { [itemId]: _lamp, ...lampItems } = state.lampItems
      return { items: rest, lampItems }
    })
  },

  setDoorOpenState: (doorId, value) => {
    set((state) => ({
      doors: {
        ...state.doors,
        [doorId]: {
          ...state.doors[doorId],
          ...value,
        },
      },
    }))
  },

  removeDoorOpenState: (doorId) => {
    set((state) => {
      const { [doorId]: _, ...rest } = state.doors
      return { doors: rest }
    })
  },

  startDoorAnimation: (doorId, value) => {
    set((state) => ({
      doorAnimations: {
        ...state.doorAnimations,
        [doorId]: value,
      },
    }))
  },

  cancelDoorAnimation: (doorId) => {
    set((state) => {
      const { [doorId]: _, ...rest } = state.doorAnimations
      return { doorAnimations: rest }
    })
  },

  setWindowOpenState: (windowId, value) => {
    set((state) => ({
      windows: {
        ...state.windows,
        [windowId]: {
          ...state.windows[windowId],
          ...value,
        },
      },
    }))
  },

  removeWindowOpenState: (windowId, field) => {
    set((state) => {
      const { [windowId]: current, ...rest } = state.windows
      if (!field) return { windows: rest }
      const { [field]: _, ...remaining } = current ?? {}
      return { windows: Object.keys(remaining).length ? { ...rest, [windowId]: remaining } : rest }
    })
  },

  startWindowAnimation: (windowId, value) => {
    set((state) => ({
      windowAnimations: {
        ...state.windowAnimations,
        [windowId]: { ...state.windowAnimations[windowId], [value.field]: value },
      },
    }))
  },

  cancelWindowAnimation: (windowId, field) => {
    set((state) => {
      const { [windowId]: current, ...rest } = state.windowAnimations
      if (!field) return { windowAnimations: rest }
      const { [field]: _, ...remaining } = current ?? {}
      return {
        windowAnimations: Object.keys(remaining).length ? { ...rest, [windowId]: remaining } : rest,
      }
    })
  },

  setSkylightOpenState: (skylightId, value) => {
    set((state) => ({
      skylights: {
        ...state.skylights,
        [skylightId]: {
          ...state.skylights[skylightId],
          ...value,
        },
      },
    }))
  },

  removeSkylightOpenState: (skylightId) => {
    set((state) => {
      const { [skylightId]: _, ...rest } = state.skylights
      return { skylights: rest }
    })
  },

  startSkylightAnimation: (skylightId, value) => {
    set((state) => ({
      skylightAnimations: {
        ...state.skylightAnimations,
        [skylightId]: value,
      },
    }))
  },

  cancelSkylightAnimation: (skylightId) => {
    set((state) => {
      const { [skylightId]: _, ...rest } = state.skylightAnimations
      return { skylightAnimations: rest }
    })
  },

  initElevator: (elevatorId, levelId, carY) => {
    if (get().elevators[elevatorId]) return

    set((state) => ({
      elevators: {
        ...state.elevators,
        [elevatorId]: {
          currentLevelId: levelId,
          targetLevelId: null,
          carY,
          doorOpen: 0,
          phase: 'idle',
          phaseStartedAt: null,
          queue: [],
          requestedStops: [],
        },
      },
    }))
  },

  setElevatorState: (elevatorId, value) => {
    set((state) => {
      const current = state.elevators[elevatorId]
      if (!current) return state

      return {
        elevators: {
          ...state.elevators,
          [elevatorId]: {
            ...current,
            ...value,
          },
        },
      }
    })
  },

  removeElevator: (elevatorId) => {
    set((state) => {
      const { [elevatorId]: _, ...rest } = state.elevators
      return { elevators: rest }
    })
  },
}))
