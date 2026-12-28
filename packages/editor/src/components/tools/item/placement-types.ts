import type { AnyNodeId } from '@pascal-app/core'

type SurfaceType =
  | 'floor'
  | 'wall'
  | 'roof-wall'
  | 'block-face'
  | 'ceiling'
  | 'item-surface'
  | 'shelf-surface'

/**
 * Tracks which surface the draft item is currently on.
 * Replaces the scattered isOnWall, isOnCeiling refs and currentWallId, currentCeilingId variables.
 */
export interface PlacementState {
  surface: SurfaceType
  wallId: string | null
  /**
   * Active roof-segment when `surface === 'roof-wall'` — wall-attach
   * items also host on the vertical wall faces a roof segment generates
   * (base walls + coplanar gable ends).
   */
  roofSegmentId: string | null
  /** Active planar node face used as a wall-like attachment host. */
  blockId?: AnyNodeId | null
  ceilingId: string | null
  surfaceItemId: string | null
  /**
   * Active shelf when `surface === 'shelf-surface'`. Items host on the
   * shelf board closest to the cursor's local Y; the row index isn't
   * stored separately because every move re-derives it from cursor
   * position via `shelfRowSurfaceYs`.
   */
  shelfId: string | null
}
