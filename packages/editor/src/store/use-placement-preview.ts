// Ephemeral store for a placement tool's 2D floor-plan ghost. A registry
// placement tool (e.g. column / elevator) publishes a fully-positioned,
// transient preview node on each `grid:move`; the floor-plan
// placement-preview layer subscribes and renders the node's `def.floorplan`
// footprint as a faint ghost that follows the cursor. The 3D view already
// shows a translucent mesh preview, so this only feeds the 2D layer.
//
// Editor-only: the read-only viewer route never places nodes. Lives here
// rather than in `core` for that reason; node-kind tools (e.g. column) reach
// it through the `@pascal-app/editor` public surface, the same way they
// already consume `triggerSFX`. Producers clear on commit, cancel, and
// unmount.

import type { AnyNode } from '@pascal-app/core'
import { create } from 'zustand'

export type PlacementPreviewDimension = {
  id: string
  start: [number, number, number]
  end: [number, number, number]
  offsetNormal: [number, number]
  offsetDistance: number
  value: number
  /** A click on it types it; any other is only read, and the pointer goes through it. */
  typeable?: boolean
  renderIn3d?: boolean
  renderInFloorplan?: boolean
}

type PlacementPreviewState = {
  /** Transient preview node, already positioned + rotated at the (snapped,
   *  aligned) cursor. `null` when no placement is active. */
  node: AnyNode | null
  valid: boolean
  reason: string | null
  /** Level-local cursor point a refusal reason is shown beside, in both views. */
  reasonAt: [number, number, number] | null
  setValidity(
    valid: boolean,
    reason?: string | null,
    reasonAt?: [number, number, number] | null,
  ): void
  contextNodes: AnyNode[]
  /** Optional synthetic parent for the preview's `def.floorplan` context.
   *  Door / window glyph builders need `ctx.parent` to be a wall to draw their
   *  real symbol (swing arc / panes); off any real wall we hand them a
   *  synthetic wall segment centred at the cursor so the floating ghost shows
   *  the faithful blueprint symbol instead of a bare rectangle. `null` for
   *  self-contained kinds (column / elevator). */
  parentNode: AnyNode | null
  dimensions: PlacementPreviewDimension[]
  activeDimensionId: string | null
  dimensionInput: string
  set(
    node: AnyNode | null,
    parentNode?: AnyNode | null,
    dimensions?: PlacementPreviewDimension[],
    contextNodes?: AnyNode[],
  ): void
  selectDimension(id: string | null): void
  setDimensionInput(value: string): void
  clearDimensionEditor(): void
  clear(): void
}

// Shared empties: a cursor-rate publish without dimensions must not wake their subscribers.
const NO_DIMENSIONS: PlacementPreviewDimension[] = []
const NO_NODES: AnyNode[] = []

const usePlacementPreview = create<PlacementPreviewState>((set) => ({
  node: null,
  valid: true,
  reason: null,
  reasonAt: null,
  // Said at every pointer move, mostly unchanged: only a change may wake what listens.
  setValidity: (valid, reason = null, reasonAt = null) =>
    set((state) =>
      state.valid === valid &&
      state.reason === reason &&
      (state.reasonAt === reasonAt ||
        (!!reasonAt && !!state.reasonAt?.every((value, axis) => value === reasonAt[axis])))
        ? state
        : { valid, reason, reasonAt },
    ),
  contextNodes: [],
  parentNode: null,
  dimensions: [],
  activeDimensionId: null,
  dimensionInput: '',
  set: (node, parentNode = null, dimensions = NO_DIMENSIONS, contextNodes = NO_NODES) =>
    set((state) => {
      const activeDimensionId = dimensions.some(
        (dimension) => dimension.id === state.activeDimensionId,
      )
        ? state.activeDimensionId
        : null
      return {
        node,
        contextNodes,
        parentNode,
        dimensions,
        activeDimensionId,
        dimensionInput: activeDimensionId ? state.dimensionInput : '',
      }
    }),
  selectDimension: (id) => set({ activeDimensionId: id, dimensionInput: '' }),
  setDimensionInput: (dimensionInput) => set({ dimensionInput }),
  clearDimensionEditor: () => set({ activeDimensionId: null, dimensionInput: '' }),
  clear: () =>
    set((state) =>
      state.node === null &&
      state.valid &&
      state.reason === null &&
      state.reasonAt === null &&
      state.parentNode === null &&
      state.contextNodes.length === 0 &&
      state.dimensions.length === 0 &&
      state.activeDimensionId === null &&
      state.dimensionInput === ''
        ? state
        : {
            node: null,
            valid: true,
            reason: null,
            reasonAt: null,
            contextNodes: [],
            parentNode: null,
            dimensions: [],
            activeDimensionId: null,
            dimensionInput: '',
          },
    ),
}))

export default usePlacementPreview
