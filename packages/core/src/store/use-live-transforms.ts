// Ephemeral live transform state for nodes being actively dragged/moved.
// This decouples 2D (floorplan) and 3D (viewer) so neither needs to peek
// into the other's scene graph during drag operations.

import { createTransientFacade } from './transient-facade'

export type LiveTransform = {
  position: [number, number, number]
  rotation: number // Y-axis rotation (plan-view rotation)
  /**
   * Pointer-decided support cap (level-local Y) published by 3D drags:
   * the elevation of the surface the cursor ray actually points at. The
   * floor-elevation system passes it to the slab-support election so a
   * deck above the aimed-at floor never lifts the dragged node. Absent
   * for 2D floorplan drags (no camera ray) — election stays uncapped.
   */
  supportElevationCap?: number
  /**
   * `position` is in the node's own parent frame, exactly like its `position`
   * field (the gesture runner's rigid previews). Renderers apply it in place
   * and the plan keeps the node's host. Unset: a mover publishing in the level
   * frame.
   */
  hostLocal?: true
}

type LiveTransformState = {
  transforms: Map<string, LiveTransform>
  set(nodeId: string, transform: LiveTransform): void
  get(nodeId: string): LiveTransform | undefined
  clear(nodeId: string): void
  clearAll(): void
}

const useLiveTransforms = createTransientFacade<LiveTransformState>(
  'use-live-transforms',
  { transforms: 'transforms' },
  (set, get) => ({
    transforms: new Map(),
    set: (nodeId, transform) =>
      set((state) => {
        const next = new Map(state.transforms)
        next.set(nodeId, transform)
        return { transforms: next }
      }),
    get: (nodeId) => get().transforms.get(nodeId),
    clear: (nodeId) =>
      set((state) => {
        const next = new Map(state.transforms)
        next.delete(nodeId)
        return { transforms: next }
      }),
    clearAll: () => set({ transforms: new Map() }),
  }),
)

/** For what draws the scene. */
export const useDrawnTransforms = useLiveTransforms.drawn

export default useLiveTransforms
