// Ephemeral store for the fence tool's click-chaining start point.
// The 3D tool (`@pascal-app/nodes` fence/tool.tsx) owns node
// creation for both views; after each chained commit it publishes the
// created segment's resolved end here so the 2D floor-plan draft chains its
// next segment from the same point instead of re-deriving it through a
// different snap pipeline. Cleared on cancel, single-segment commit, and
// unmount — never persisted, never in undo history.

import { create } from 'zustand'
import type { WallPlanPoint } from '../components/tools/wall/wall-snap-geometry'

type SegmentKind = 'fence'

type SegmentDraftChainState = {
  fence: WallPlanPoint | null
  setChainStart(kind: SegmentKind, point: WallPlanPoint | null): void
  clear(kind: SegmentKind): void
}

const useSegmentDraftChain = create<SegmentDraftChainState>((set) => ({
  fence: null,
  setChainStart: (kind, point) => set({ [kind]: point }),
  clear: (kind) => set({ [kind]: null }),
}))

export default useSegmentDraftChain
