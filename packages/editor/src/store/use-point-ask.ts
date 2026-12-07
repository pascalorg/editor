'use client'

import type { PointAskSubmit, PointCamera } from '@pascal-app/core'
import { create } from 'zustand'
import type { EnrichedCapture } from '../lib/enriched-capture/enrich'
import type { CompareRefusal } from '../lib/point-ask/compare'
import { createPin, type PinEvent, type PinModel, reducePin } from '../lib/point-ask/pin-machine'
import type {
  PointTarget,
  PointViewport,
  Rect,
  ScreenPoint,
  WorldFootprint,
} from '../lib/point-ask/types'

// Point and ask's state (the owner, 8 October). Everything the overlay draws comes from here, and
// everything that changes per frame (positions) is derived from it, not stored in it.

export type WorldBox = { min: [number, number, number]; max: [number, number, number] }

/** A pointed element with its world box, so the overlay can outline and anchor to it. */
export type BubbleTarget = PointTarget & { box: WorldBox | null }

export type PointHit = {
  point: [number, number, number]
  normal: [number, number, number]
  face?: 'interior' | 'exterior' | 'top' | 'bottom'
}

export type PointHover = {
  target: BubbleTarget
  /** The surface the pick came through when it picked its room (the "⌥ the wall" line). */
  ambiguous: boolean
  hit: PointHit
  viewport?: PointViewport
}

export type PointCrop = {
  state: 'none' | 'pending' | 'ready' | 'failed'
  dataUrl?: string
  width?: number
  height?: number
  marked?: boolean
  enriched?: EnrichedCapture
}

/** A dragged rectangle (spec 2.3): drawn while the person drags, then settled until the ask goes or is dismissed. */
export type RegionState = {
  rect: Rect
  sizeLabel: string | null
  settled: boolean
  /** Changes when the shutter fires, so the marquee flashes once. */
  flashKey: number
}

/** What a region bubble is about: the rectangle, the point its tail points at, and what is in it. */
export type BubbleArea = {
  rect: Rect
  click: ScreenPoint
  ids: string[]
  more: number
}

export type PointBubble = {
  targets: BubbleTarget[]
  /** The exact point hit, or a dragged region's centre surface hit, in world metres. */
  anchor: [number, number, number]
  hit: PointHit
  gesture: 'click' | 'multi' | 'region'
  /** The moment of pointing (pointer-down), ISO. */
  capturedAt: string
  /** The view the person pointed from, recorded at pointer-down. */
  camera: PointCamera | null
  crop: PointCrop
  draft: string
  /** Why the last send did not go (out of credits, no chat): shown in the bubble, the draft kept. */
  error: string | null
  /** A region's rectangle, 0-1 of the canvas, when the gesture was a drag. */
  region?: [number, number, number, number]
  /** Friendly room or level label when pointing freely without an element target. */
  locationLabel?: string
  footprint?: WorldFootprint
  /** Set when the bubble is about a region: it is a view, not a selection, so it has no targets. */
  area?: BubbleArea
  /**
   * Set when the bubble asks for more on what a done pin changed ("Change more"): that pin gives
   * way while the bubble is open and goes when this ask is sent. The chips offer something else.
   */
  changesAsk?: { askId: string; after: string }
  viewport?: PointViewport
}

export type PinRecord = {
  model: PinModel
  /** Persistent host comments open only by click and stay until the host removes them. */
  behavior?: 'persistent'
  footprint?: WorldFootprint
  /** The spot in the world at send, so the pin shows where it was planted when its target is gone. */
  anchor: [number, number, number]
  /** The same spot in the first target's own frame, so it rides along when Pascal moves the element. */
  local: { nodeId: string; offset: [number, number, number] } | null
  /** "Window · Kitchen, north wall": the chat chip's words. */
  label: string
  levelId: string | null
  viewport?: PointViewport
  before?: PointCrop
  after?: PointCrop
  /** When the pin may retire (ms epoch), set once its turn ends and it is out of the person's way. */
  retireAt: number | null
  /** What was handed to the chat, kept for "Try again". */
  submit?: PointAskSubmit
  /** "Change more" was sent from this pin's card: the new ask's pin stands in for it. */
  supersededBy?: string
  createdAt: number
}

type PointAskState = {
  active: boolean
  /** A tap latched the mode; a hold keeps it only while the key is down. */
  latched: boolean
  hover: PointHover | null
  alt: boolean
  shift: boolean
  bubble: PointBubble | null
  /** Drafts kept per first target until the mode leaves ("no, that one" keeps the words). */
  drafts: Record<string, string>
  /** Monotonic per-key mutation counter so an async refusal never overwrites a newer edit. */
  draftVersions: Record<string, number>
  pins: Record<string, PinRecord>
  pinOrder: string[]
  /** The host's "Playful touches" setting: false turns the flash, ripples and sounds off. */
  playful: boolean
  /** Pascal is on a turn, so a new ask will wait its turn (the Send button says Queue). */
  busy: boolean
  /**
   * Messages already wait in the chat's queue, or are held there after an error: a new ask goes
   * behind them (the Send button says Queue) though no turn runs. Apart from `busy`, which says a
   * turn runs and ends Follow Pascal and settles the pins.
   */
  behindQueue: boolean
  /** The pin whose card is open (hover or focus of the pin, or its own 4 s opening). */
  cardFor: string | null
  /** Which viewport's pin opened the card (disambiguates Split 2D+3D). */
  cardViewport: PointViewport | null
  /** The rectangle being dragged or just released. */
  region: RegionState | null
  /** The ask whose "before" is on screen while a compare control is held, or null. */
  comparing: string | null
  /** A hold that did not start, for its card to say why. */
  compareRefusal: { askId: string; reason: CompareRefusal } | null
  /** How the last bubble left, so the exit can fold into a pin (send) or just shrink (dismiss). */
  closeKind: 'send' | 'dismiss'
  interactionEpoch: number

  setActive: (active: boolean, latched?: boolean) => void
  setLatched: (latched: boolean) => void
  setRegion: (region: RegionState | null) => void
  setComparing: (askId: string | null) => void
  setCompareRefusal: (refusal: { askId: string; reason: CompareRefusal } | null) => void
  setModifiers: (alt: boolean, shift: boolean) => void
  setHover: (hover: PointHover | null) => void
  openBubble: (bubble: PointBubble) => void
  patchBubble: (patch: Partial<PointBubble>) => void
  closeBubble: (kind?: 'send' | 'dismiss') => void
  rememberDraft: (key: string | null, text: string, options?: { touch?: boolean }) => void
  addPin: (pin: PinRecord) => void
  patchPin: (askId: string, patch: Partial<Omit<PinRecord, 'model'>>) => void
  dispatchPin: (askId: string, event: PinEvent) => void
  removePin: (askId: string) => void
  setPlayful: (playful: boolean) => void
  setBusy: (busy: boolean) => void
  setBehindQueue: (behindQueue: boolean) => void
  openCard: (askId: string | null, viewport?: PointViewport | null) => void
}

export function pointAskDraftKey(
  targets: readonly Pick<BubbleTarget, 'id'>[],
  area?: Pick<NonNullable<PointBubble['area']>, 'ids'>,
): string | null {
  if (targets.length > 0) return targets[0]!.id
  if (area && area.ids.length > 0) return `region:${area.ids.join()}`
  return null
}

export const usePointAsk = create<PointAskState>((set) => ({
  active: false,
  latched: false,
  hover: null,
  alt: false,
  shift: false,
  bubble: null,
  interactionEpoch: 0,
  drafts: {},
  draftVersions: {},
  pins: {},
  pinOrder: [],
  playful: true,
  busy: false,
  behindQueue: false,
  cardFor: null,
  cardViewport: null,
  closeKind: 'dismiss',
  region: null,
  comparing: null,
  compareRefusal: null,

  setActive: (active, latched = false) =>
    set((state) => {
      if (active === state.active && latched === state.latched) return state
      const nextEpoch =
        active !== state.active ? state.interactionEpoch + 1 : state.interactionEpoch
      if (active) return { active, latched, interactionEpoch: nextEpoch }
      let drafts = state.drafts
      let draftVersions = state.draftVersions
      if (state.bubble) {
        const key = pointAskDraftKey(state.bubble.targets, state.bubble.area)
        if (key) {
          const text = state.bubble.draft
          const changed = (drafts[key] ?? '') !== text
          if (changed) {
            drafts = { ...drafts }
            if (text) drafts[key] = text
            else delete drafts[key]
          }
          if (changed || text.length > 0) {
            draftVersions = {
              ...draftVersions,
              [key]: (draftVersions[key] ?? 0) + 1,
            }
          }
        }
      }
      return {
        active: false,
        latched: false,
        hover: null,
        bubble: null,
        region: null,
        drafts,
        draftVersions,
        interactionEpoch: nextEpoch,
      }
    }),
  setLatched: (latched) => set((state) => (state.latched === latched ? state : { latched })),
  setRegion: (region) => set((state) => (state.region === region ? state : { region })),
  setComparing: (comparing) =>
    set((state) => (state.comparing === comparing ? state : { comparing })),
  setCompareRefusal: (compareRefusal) => set({ compareRefusal }),
  setModifiers: (alt, shift) =>
    set((state) => (state.alt === alt && state.shift === shift ? state : { alt, shift })),
  setHover: (hover) =>
    set((state) => {
      if (state.hover === hover) return state
      if (state.hover && hover && state.hover.target.id === hover.target.id) {
        const same =
          state.hover.ambiguous === hover.ambiguous &&
          state.hover.hit.point.every((v, i) => v === hover.hit.point[i])
        if (same) return state
      }
      return { hover }
    }),
  openBubble: (bubble) =>
    set((state) => {
      let draftVersions = state.draftVersions
      if (bubble.draft.length > 0) {
        const key = pointAskDraftKey(bubble.targets, bubble.area)
        if (key) {
          draftVersions = {
            ...draftVersions,
            [key]: (draftVersions[key] ?? 0) + 1,
          }
        }
      }
      return { bubble, draftVersions, interactionEpoch: state.interactionEpoch + 1 }
    }),
  patchBubble: (patch) =>
    set((state) => {
      if (!state.bubble) return state
      const nextBubble = { ...state.bubble, ...patch }
      let draftVersions = state.draftVersions
      if (patch.draft !== undefined && patch.draft !== state.bubble.draft) {
        const key = pointAskDraftKey(nextBubble.targets, nextBubble.area)
        if (key) {
          draftVersions = {
            ...draftVersions,
            [key]: (draftVersions[key] ?? 0) + 1,
          }
        }
      }
      return { bubble: nextBubble, draftVersions }
    }),
  closeBubble: (kind = 'dismiss') =>
    set((state) => (state.bubble ? { bubble: null, closeKind: kind } : state)),
  rememberDraft: (key, text, options) =>
    set((state) => {
      if (!key) return state
      const changed = (state.drafts[key] ?? '') !== text
      if (!changed && !text && !options?.touch) return state
      const drafts = changed ? { ...state.drafts } : state.drafts
      if (changed) {
        if (text) drafts[key] = text
        else delete drafts[key]
      }
      return {
        drafts,
        draftVersions: {
          ...state.draftVersions,
          [key]: (state.draftVersions[key] ?? 0) + 1,
        },
      }
    }),
  addPin: (pin) =>
    set((state) => ({
      pins: { ...state.pins, [pin.model.askId]: pin },
      pinOrder: [...state.pinOrder.filter((id) => id !== pin.model.askId), pin.model.askId],
    })),
  patchPin: (askId, patch) =>
    set((state) => {
      const pin = state.pins[askId]
      return pin ? { pins: { ...state.pins, [askId]: { ...pin, ...patch } } } : state
    }),
  dispatchPin: (askId, event) =>
    set((state) => {
      const pin = state.pins[askId]
      if (!pin) return state
      const model = reducePin(pin.model, event)
      return model === pin.model ? state : { pins: { ...state.pins, [askId]: { ...pin, model } } }
    }),
  removePin: (askId) =>
    set((state) => {
      if (!state.pins[askId]) return state
      const pins = { ...state.pins }
      delete pins[askId]
      return {
        pins,
        pinOrder: state.pinOrder.filter((id) => id !== askId),
        cardFor: state.cardFor === askId ? null : state.cardFor,
        cardViewport: state.cardFor === askId ? null : state.cardViewport,
      }
    }),
  setPlayful: (playful) => set((state) => (state.playful === playful ? state : { playful })),
  setBusy: (busy) => set((state) => (state.busy === busy ? state : { busy })),
  setBehindQueue: (behindQueue) =>
    set((state) => (state.behindQueue === behindQueue ? state : { behindQueue })),
  openCard: (askId, viewport = null) =>
    set((state) => {
      const nextViewport = askId ? (viewport ?? null) : null
      return state.cardFor === askId && state.cardViewport === nextViewport
        ? state
        : { cardFor: askId, cardViewport: nextViewport }
    }),
}))

/** Whether a new ask waits its turn: a turn runs, or messages already wait in the queue. */
export const asksWait = (state: Pick<PointAskState, 'busy' | 'behindQueue'>) =>
  state.busy || state.behindQueue

export { createPin }
