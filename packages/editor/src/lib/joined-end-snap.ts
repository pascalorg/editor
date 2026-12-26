/**
 * Where a drawn end lands when it joins what is already there (`DrawingOutlineExtension.joins`):
 * corners, bodies and crossings first, then the grid or the 15° rays, then alignment. A run's
 * later legs hold square to the one before (`wall-run-snap`). Alt leaves the end at the pointer.
 */

import {
  getLevelBelow,
  type LevelNode,
  nodeAlignmentAnchors,
  TUNING,
  useScene,
  type WallNode,
  wallDraftFields,
  wallSegmentsCoverSegment,
} from '@pascal-app/core'
import { isMagneticSnapActive, isSnappingOff } from '../store/use-editor'
import { drawingSnapTargets, linePointSnapper, turnLeg } from './drawing-snap'
import { getWallLineKind, invisibleWallDraftSnapLines } from './wall-draw-variant'
import { publishWallRunFeedback, snapWallRunDraftPoint } from './wall-run-snap'

type PlanPoint = [number, number]

/** The storey below: corners and edges to line up with, never joined. Read once per scene. */
function seenBelow(levelId: string, kind: string) {
  const nodes = useScene.getState().nodes
  const below = getLevelBelow(levelId as LevelNode['id'], nodes)
  const lines = below ? drawingSnapTargets(below.id).lines.filter(({ type }) => type === kind) : []
  return { nodes, lines, anchors: lines.flatMap((line) => nodeAlignmentAnchors(line, nodes)) }
}

/** Whether a side only goes along what stands. An invisible wall never does: it lies on no wall. */
export const goesAlongJoined = (kind: string, levelId: string, start: PlanPoint, end: PlanPoint) =>
  getWallLineKind() !== 'invisible' &&
  wallSegmentsCoverSegment(
    start,
    end,
    drawingSnapTargets(levelId).lines.filter(({ type }) => type === kind),
  )

/** How far a placed end reaches for what it joins. */
export const joinedEndRadius = (free: boolean) =>
  free || isSnappingOff() ? 1e-3 : isMagneticSnapActive() ? TUNING.wall.join : TUNING.wall.touch

export function clearJoinedEndFeedback(): void {
  publishWallRunFeedback(null)
}

/** The run's own sides, so its next one can land on them. */
const drawnSides = (points: readonly PlanPoint[], parentId: string): WallNode[] =>
  points.slice(1).map((end, index) => ({
    object: 'node',
    id: `wall_drawn_${index}` as WallNode['id'],
    ...wallDraftFields(),
    type: 'wall',
    parentId,
    visible: true,
    metadata: {},
    children: [],
    start: points[index]!,
    end,
    frontSide: 'unknown',
    backSide: 'unknown',
  }))

/** A typed length and direction, over where the pointer would have put the end. */
function typedEnd(
  points: readonly PlanPoint[],
  end: PlanPoint,
  { length, heading }: { length?: number | null; heading?: number | null },
): PlanPoint {
  if (heading != null) return turnLeg(points, end, heading, length)
  const start = points.at(-1)!
  const [dx, dz] = [end[0] - start[0], end[1] - start[1]]
  const reach = Math.hypot(dx, dz)
  if (length == null || reach <= 1e-6) return end
  return [start[0] + (dx / reach) * length, start[1] + (dz / reach) * length]
}

export type JoinedEnd = {
  raw: PlanPoint
  points: readonly PlanPoint[]
  alt: boolean
  /** The end sets a direction from the last point (a rectangle's corner does not). */
  directed: boolean
  /** A run past its first point: where it began, and the direction it holds square to. */
  run?: { start: PlanPoint; reference: PlanPoint | null }
  length?: number | null
  heading?: number | null
}

/** Held while a kind whose ends join is drawn on a level. */
export function joinedEndSnapper(kind: string, levelId: string) {
  const snap = linePointSnapper({ type: kind, parentId: levelId })
  let seen: ReturnType<typeof seenBelow> | null = null
  return (args: JoinedEnd): { point: PlanPoint; targetIds: string[] } => {
    const { raw, points, alt, directed, run } = args
    const start = points.at(-1)
    const settle = ({ point, targetIds }: { point: PlanPoint; targetIds: string[] }) =>
      !start || !directed || (args.length == null && args.heading == null)
        ? { point, targetIds }
        : { point: typedEnd(points, point, args), targetIds: [] }
    if (alt) {
      clearJoinedEndFeedback()
      return settle({ point: raw, targetIds: [] })
    }
    const drawn = [...invisibleWallDraftSnapLines(), ...drawnSides(points, levelId)]
    if (run && start && !isSnappingOff()) {
      const caught = snapWallRunDraftPoint({
        point: raw,
        start,
        runStart: run.start,
        reference: run.reference,
        walls: [...drawingSnapTargets(levelId).lines.filter(({ type }) => type === kind), ...drawn],
        free: false,
      })
      publishWallRunFeedback(caught)
      return settle({ point: [...caught.point], targetIds: [...caught.targetWallIds] })
    }
    if (seen?.nodes !== useScene.getState().nodes) seen = seenBelow(levelId, kind)
    // From where it leads: an end runs on into what it is aimed at, and not along it.
    return settle(snap(raw, false, { start: directed ? start : undefined, drawn, seen }))
  }
}
