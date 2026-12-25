import type { AnyNodeId } from '@pascal-app/core'
import { create } from 'zustand'

/** A run a handle starts for the drawing tool: the first point is placed, the next is dragged. */
export type DrawingPull = {
  kind: string
  /** The node the next leg goes on from: the one pulled, then each leg as it is placed. */
  sourceId: AnyNodeId
  /** Where the run starts, in the plan of the level. */
  start: [number, number]
  /** The direction the first leg holds square to. */
  reference: [number, number]
  /** From the press on the handle until it is let go: the release places the first leg. */
  dragging: boolean
  /** Nothing was built along what stands: the next leg starts there, square to the way it went. */
  startFrom: (start: [number, number], reference: [number, number]) => void
  /** A leg was placed: the next one goes on from it. */
  goOn: (legId: AnyNodeId) => void
  /** The run is over, however it ended. */
  end: () => void
}

export const useDrawingPull = create<{ pull: DrawingPull | null }>(() => ({ pull: null }))

/** Places the leg the handle dragged, as last shown; set by the view that shows it. */
export const pulledLeg: { place: (() => void) | null } = { place: null }

/** The handle was let go: the leg shown is placed, and the run goes on by clicks. */
export function releaseDrawingPull(): void {
  const { pull } = useDrawingPull.getState()
  const { place } = pulledLeg
  pulledLeg.place = null
  if (!pull?.dragging) return
  useDrawingPull.setState({ pull: { ...pull, dragging: false } })
  place?.()
}
