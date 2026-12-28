// Ephemeral store for the 2D floor-plan's in-flight DRAFT preview state — the
// hot, per-pointer-move values every build/edit tool republishes on `grid:move`
// (the snapped cursor point today; fence draft endpoints as later
// slices land here). It exists so those per-move updates DON'T live in
// `FloorplanPanel`'s own `useState`: the panel is a ~10k-line component whose
// render costs ~120-220ms, so a `setState` per move made every 2D draft tool
// feel laggy. Producers write via `getState().setX(...)` (no panel re-render);
// the small overlay leaves subscribe and re-render alone. Same pattern that
// keeps stair / column / elevator placement smooth (`usePlacementPreview`).
//
// Editor-only. Producers clear on tool-inactive, commit, and unmount.

import type { WallPlanPoint } from '@pascal-app/core'
import { create } from 'zustand'

/** Screen-space (SVG-local px) cursor point — drives the coordinate badge. */
type SvgPoint = { x: number; y: number }

export type FloorplanPolygonDraftType = 'ceiling' | 'slab' | 'zone'

type FloorplanDraftPreviewState = {
  /** Snapped plan-XZ point under the cursor; drives the crosshair + the
   *  cursor-following polygon-draft preview. `null` when idle. */
  cursorPoint: WallPlanPoint | null
  /** Screen-space cursor point driving the coordinate-indicator badge. Set on
   *  every SVG `pointermove` while a build/select tool is active, so it's the
   *  single hottest 2D update — keeping it out of panel state is what stops the
   *  panel re-rendering per move. `null` when idle. */
  cursorPosition: SvgPoint | null
  /** Live END point of the open fence draft segment — the per-move
   *  endpoint that drives the 2D draft polygon + measurement; `null`
   *  unless that draft is open. The START point is mirrored here (set
   *  per click / per 3D draft move) so out-of-tree consumers — e.g. the hosted
   *  host-owned preview publishers — can observe the whole open
   *  segment; panel state remains the 2D interaction source of truth. */
  fenceDraftEnd: WallPlanPoint | null
  fenceDraftStart: WallPlanPoint | null
  /** The open leg of a duct or pipe being drawn, start and end; `null` between runs. */
  runDraft: readonly [WallPlanPoint, WallPlanPoint] | null
  polygonDraftType: FloorplanPolygonDraftType | null
  polygonDraftPoints: WallPlanPoint[]
  /** Set the snapped cursor point. No-ops (skips the store update, so
   *  subscribers don't re-render) when unchanged — `grid:move` fires far more
   *  often than the snapped cell actually changes. */
  setCursorPoint(point: WallPlanPoint | null): void
  /** Set the screen-space cursor point (deduped on x/y). */
  setCursorPosition(point: SvgPoint | null): void
  setFenceDraftEnd(point: WallPlanPoint | null): void
  setFenceDraftStart(point: WallPlanPoint | null): void
  setRunDraft(draft: readonly [WallPlanPoint, WallPlanPoint] | null): void
  setPolygonDraft(type: FloorplanPolygonDraftType | null, points: readonly WallPlanPoint[]): void
  reset(): void
}

function planPointsEqual(a: readonly WallPlanPoint[], b: readonly WallPlanPoint[]) {
  return (
    a.length === b.length &&
    a.every((point, index) => point[0] === b[index]?.[0] && point[1] === b[index]?.[1])
  )
}

function setPlanPointField(
  field: 'fenceDraftEnd' | 'fenceDraftStart',
  point: WallPlanPoint | null,
) {
  return (
    state: FloorplanDraftPreviewState,
  ): Partial<FloorplanDraftPreviewState> | typeof state => {
    const prev = state[field]
    if (!point && !prev) return state
    if (point && prev && prev[0] === point[0] && prev[1] === point[1]) return state
    return { [field]: point }
  }
}

export const useFloorplanDraftPreview = create<FloorplanDraftPreviewState>((set) => ({
  cursorPoint: null,
  cursorPosition: null,
  fenceDraftEnd: null,
  fenceDraftStart: null,
  runDraft: null,
  polygonDraftType: null,
  polygonDraftPoints: [],
  setCursorPoint: (point) =>
    set((state) => {
      const prev = state.cursorPoint
      if (!point && !prev) return state
      if (point && prev && prev[0] === point[0] && prev[1] === point[1]) return state
      return { cursorPoint: point }
    }),
  setCursorPosition: (point) =>
    set((state) => {
      const prev = state.cursorPosition
      if (!point && !prev) return state
      if (point && prev && prev.x === point.x && prev.y === point.y) return state
      return { cursorPosition: point }
    }),
  setFenceDraftEnd: (point) => set(setPlanPointField('fenceDraftEnd', point)),
  setFenceDraftStart: (point) => set(setPlanPointField('fenceDraftStart', point)),
  setRunDraft: (draft) =>
    set((state) =>
      state.runDraft === draft ||
      (draft && state.runDraft && planPointsEqual(state.runDraft, draft))
        ? state
        : { runDraft: draft },
    ),
  setPolygonDraft: (type, points) =>
    set((state) =>
      state.polygonDraftType === type && planPointsEqual(state.polygonDraftPoints, points)
        ? state
        : { polygonDraftType: type, polygonDraftPoints: points.map(([x, z]) => [x, z]) },
    ),
  reset: () =>
    set((state) =>
      state.cursorPoint === null &&
      state.cursorPosition === null &&
      state.fenceDraftEnd === null &&
      state.fenceDraftStart === null &&
      state.runDraft === null &&
      state.polygonDraftType === null &&
      state.polygonDraftPoints.length === 0
        ? state
        : {
            cursorPoint: null,
            cursorPosition: null,
            fenceDraftEnd: null,
            fenceDraftStart: null,
            runDraft: null,
            polygonDraftType: null,
            polygonDraftPoints: [],
          },
    ),
}))
