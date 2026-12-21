// Ephemeral store for the wall / fence tools' click-chaining start points.
// The 3D tools (`@pascal-app/nodes` wall/tool.tsx, fence/tool.tsx) own node
// creation for both views; after each chained commit they publish the
// created segment's resolved end here so the 2D floor-plan draft chains its
// next segment from the same point instead of re-deriving it through a
// different snap pipeline. Cleared on cancel, single-segment commit, and
// unmount — never persisted, never in undo history.

import { create } from 'zustand'
import type { WallPlanPoint } from '../components/tools/wall/wall-snap-geometry'

type SegmentKind = 'wall' | 'fence'

type SegmentDraftChainState = {
  wall: WallPlanPoint | null
  fence: WallPlanPoint | null
  refused: Record<SegmentKind, boolean>
  setChainStart(kind: SegmentKind, point: WallPlanPoint | null): void
  refuse(kind: SegmentKind): void
  clear(kind: SegmentKind): void
}

const useSegmentDraftChain = create<SegmentDraftChainState>((set, get) => ({
  wall: null,
  fence: null,
  refused: { wall: false, fence: false },
  setChainStart: (kind, point) =>
    set((state) => ({ [kind]: point, refused: { ...state.refused, [kind]: false } })),
  refuse: (kind) => set((state) => ({ refused: { ...state.refused, [kind]: true } })),
  clear: (kind) => get().setChainStart(kind, null),
}))

export default useSegmentDraftChain
