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
  wallRefused: boolean
  setChainStart(kind: SegmentKind, point: WallPlanPoint | null): void
  refuseWall(): void
  clear(kind: SegmentKind): void
}

const useSegmentDraftChain = create<SegmentDraftChainState>((set) => ({
  wall: null,
  fence: null,
  wallRefused: false,
  setChainStart: (kind, point) =>
    set(kind === 'wall' ? { wall: point, wallRefused: false } : { fence: point }),
  refuseWall: () => set({ wallRefused: true }),
  clear: (kind) => set(kind === 'wall' ? { wall: null, wallRefused: false } : { fence: null }),
}))

export default useSegmentDraftChain
