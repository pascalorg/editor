import {
  type AnyNodeId,
  planWallSplitAtPoint,
  snapPointAlongAngleRay,
  TUNING,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import { resolveSnapFlags } from '../../../lib/snapping-mode'
import useEditor, { getActiveSnappingMode } from '../../../store/use-editor'
import {
  distanceSquared,
  findWallBodySnapTarget,
  findWallSnapTarget,
  findWallSpecialPointSnap,
  type WallDraftSnapResult,
  type WallPlanPoint,
  type WallSnapRadii,
  wallIdsAtSnapPoint,
} from './wall-snap-geometry'

// The pure snap geometry lives in `./wall-snap-geometry`; re-exported here so
// existing importers (fence drafting, the editor barrel) keep their paths.
export {
  chainEndJoinsExistingWall,
  findWallSnapTarget,
  type WallDraftSnapKind,
  type WallDraftSnapResult,
  type WallPlanPoint,
  type WallSnapRadii,
} from './wall-snap-geometry'

/** Kept for published plugins (bath space): how near a wall an end joins it with snapping off. */
export const WALL_CONNECT_SNAP_RADIUS = TUNING.wall.touch

export const WALL_MIN_LENGTH = 0.01

export function getSegmentGridStep(): number {
  // A 0 step means "no grid lattice" — every grid-snap consumer guards on
  // `step <= 0` and returns the raw value, so disabling grid here suppresses
  // the lattice for walls, fences, and every node move/affordance that reads
  // this choke point, without retuning their snap math.
  return resolveSnapFlags(getActiveSnappingMode()).grid ? useEditor.getState().gridSnapStep : 0
}

export function snapScalarToGrid(value: number, step = TUNING.grid.plan): number {
  if (step <= 0) return value
  return Math.round(value / step) * step
}

export function snapPointToGrid(point: WallPlanPoint, step = TUNING.grid.plan): WallPlanPoint {
  return [snapScalarToGrid(point[0], step), snapScalarToGrid(point[1], step)]
}

export function resolveEndpointWallSplit(args: {
  point: WallPlanPoint
  /** Level the moved wall lives on — only its walls are split candidates. */
  levelId: string | null
  /** The moved wall + every wall receiving an endpoint update in the same commit. */
  ignoreWallIds: string[]
  /**
   * Capture radius. The endpoint already snapped onto the wall body during
   * the drag, so the tight connect radius (drop genuinely on the wall) is
   * the default.
   */
  radius?: number
}): WallPlanPoint | null {
  const { point, levelId, ignoreWallIds, radius = TUNING.wall.touch } = args
  const { nodes, applyNodeChanges } = useScene.getState()
  const result = planWallSplitAtPoint(nodes, {
    point,
    levelId: levelId as AnyNodeId | null,
    ignoreWallIds,
    radius,
  })
  if (!result.ok) return null
  const { plan } = result
  if (
    plan.changes.create.length > 0 ||
    plan.changes.update.length > 0 ||
    plan.changes.delete.length > 0
  ) {
    applyNodeChanges(plan.changes)
  }
  return plan.point
}

type SnapWallDraftArgs = {
  point: WallPlanPoint
  walls: WallNode[]
  start?: WallPlanPoint
  angleSnap?: boolean
  ignoreWallIds?: string[]
  bypassSnap?: boolean
  /** Override the grid step. */
  step?: number
  /**
   * Magnetic snapping to existing wall geometry (corners, midpoints,
   * crossings, wall bodies). When `false`, only grid/angle snap applies and
   * `snap` is always `null`. Defaults to `true` so callers that don't care
   * keep the prior behaviour.
   */
  magnetic?: boolean
  /**
   * Optional grid-snap override, in the caller's plan frame. When omitted,
   * falls back to the building-local grid at `step` — the lattice the wall
   * tools draft on, square to the house however the building is turned.
   */
  gridSnap?: (point: WallPlanPoint) => WallPlanPoint
  /** Optional magnetic snap radii. Omitted means wall tools keep their defaults. */
  snapRadii?: WallSnapRadii
  /**
   * The point is a wall end (drawn or dragged): in the non-magnetic modes an
   * end aimed into another wall's drawn body, or within the connect radius of
   * either face, lands on that wall's reference line — where the wall
   * topology T-joins it — ahead of the grid / angle placement, keeping the
   * segment's direction from `start` (see `findWallBodySnapTarget`). Without
   * it the grid quantises an end aimed at a face to the nearest lattice point,
   * a fraction short of the face, and the end stays open with a gap.
   */
  captureWallBodies?: boolean
  /**
   * The walls `captureWallBodies` may join an end into; `walls` when omitted.
   * A body capture T-joins the wall, so a caller that adds reference walls it
   * can't join (the floor below) keeps them out of this list while they still
   * serve the corner and edge snaps.
   */
  bodyWalls?: WallNode[]
}

export function snapWallDraftPointDetailed(args: SnapWallDraftArgs): WallDraftSnapResult {
  const {
    point,
    walls,
    start,
    angleSnap = false,
    ignoreWallIds,
    bypassSnap = false,
    step: overrideStep,
    magnetic = true,
    gridSnap,
    snapRadii,
    captureWallBodies = false,
    bodyWalls = walls,
  } = args

  if (bypassSnap) return { point, snap: null, targetWallIds: [] }

  // Discrete special points (corner / midpoint / crossing) are taken from the
  // raw cursor so an interim grid snap can't mask them. A corner always wins,
  // then the nearer of midpoint / crossing — see `findWallSpecialPointSnap`.
  if (magnetic) {
    const special = findWallSpecialPointSnap(point, walls, ignoreWallIds, snapRadii)
    if (special) return special
  }

  const step = overrideStep ?? getSegmentGridStep()
  // The angle path snaps the distance ALONG the 15° ray from `start`, so the
  // `gridSnap` override only applies when the angle lock is off.
  const basePoint: WallPlanPoint =
    start && angleSnap
      ? [...snapPointAlongAngleRay(start, point, TUNING.turn.step, step)]
      : gridSnap
        ? gridSnap(point)
        : snapPointToGrid(point, step)

  if (magnetic) {
    const wallSnap = findWallSnapTarget(basePoint, walls, {
      ignoreWallIds,
      radius: snapRadii?.wall,
    })
    if (wallSnap) {
      return {
        point: wallSnap,
        snap: 'wall',
        targetWallIds: wallIdsAtSnapPoint(wallSnap, walls, ignoreWallIds),
      }
    }
    return { point: basePoint, snap: null, targetWallIds: [] }
  }

  // Non-magnetic modes (grid / off / angles): connectivity still sticks so a
  // room can close, but only within a tight radius — placement elsewhere is left
  // to the mode (grid quantise / angle lock / free). Snap from the already
  // positioned `basePoint` so the mode's placement is respected right up to the
  // wall, then the last few cm stick onto it (and the beacon shows).
  const connectRadii: WallSnapRadii = {
    endpoint: TUNING.wall.touch,
    midpoint: TUNING.wall.touch,
    intersection: TUNING.wall.touch,
    wall: TUNING.wall.touch,
  }
  const connectSpecial = findWallSpecialPointSnap(basePoint, walls, ignoreWallIds, connectRadii)
  if (connectSpecial) return connectSpecial
  // A wall end aimed into a wall's body joins it, whichever lattice point or
  // ray station the mode picked near its face.
  const bodySnap = captureWallBodies
    ? findWallBodySnapTarget(point, bodyWalls, {
        ignoreWallIds,
        placed: basePoint,
        start,
        margin: TUNING.wall.touch,
      })
    : null
  if (bodySnap) {
    // An end aimed into a corner block joins the corner, and reads as one.
    const atCorner = bodyWalls.some(
      (wall) =>
        !ignoreWallIds?.includes(wall.id) &&
        (distanceSquared(bodySnap, wall.start) <= 1e-12 ||
          distanceSquared(bodySnap, wall.end) <= 1e-12),
    )
    return {
      point: bodySnap,
      snap: atCorner ? 'endpoint' : 'wall',
      targetWallIds: wallIdsAtSnapPoint(bodySnap, walls, ignoreWallIds),
    }
  }
  const connectWall = findWallSnapTarget(basePoint, walls, {
    ignoreWallIds,
    radius: TUNING.wall.touch,
  })
  if (connectWall) {
    return {
      point: connectWall,
      snap: 'wall',
      targetWallIds: wallIdsAtSnapPoint(connectWall, walls, ignoreWallIds),
    }
  }

  return { point: basePoint, snap: null, targetWallIds: [] }
}

export function snapWallDraftPoint(args: SnapWallDraftArgs): WallPlanPoint {
  return snapWallDraftPointDetailed(args).point
}

export function isSegmentLongEnough(start: WallPlanPoint, end: WallPlanPoint): boolean {
  return distanceSquared(start, end) >= WALL_MIN_LENGTH * WALL_MIN_LENGTH
}
