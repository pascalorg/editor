/**
 * Where a drawn end lands when it joins what is already there (`DrawingOutlineExtension.joins`):
 * corners, bodies and crossings first, then the grid or the 15° rays, then alignment. A run's
 * later legs hold square to the one before (`wall-run-snap`). Alt leaves the end at the pointer.
 */

import {
  type AlignmentAnchor,
  type AnyNode,
  collectAlignmentAnchors,
  getLevelBelow,
  hasNativeTrait,
  type LevelNode,
  resolveAlignment,
  TUNING,
  useScene,
  type WallNode,
  wallDraftFields,
  wallSegmentsCoverSegment,
} from '@pascal-app/core'
import { snapWallDraftPointDetailed } from '../components/tools/wall/wall-drafting'
import useAlignmentGuides from '../store/use-alignment-guides'
import {
  isAlignmentGuideActive,
  isAngleSnapActive,
  isMagneticSnapActive,
} from '../store/use-editor'
import useWallSnapIndicator from '../store/use-wall-snap-indicator'
import { turnLeg } from './drawing-snap'
import { getWallLineKind, invisibleWallDraftSnapLines } from './wall-draw-variant'
import { isWallRunFree, publishWallRunFeedback, snapWallRunDraftPoint } from './wall-run-snap'

type PlanPoint = [number, number]

export type JoinedEndTargets = {
  nodes: Readonly<Record<string, AnyNode>>
  /** What an end can join. */
  walls: WallNode[]
  /** The storey below: corners and edges to line up with, never joined. */
  below: WallNode[]
  anchors: AlignmentAnchor[]
}

/** Captured once per scene revision; a pointer move never reads the document. */
export function joinedEndTargets(levelId: string): JoinedEndTargets {
  const nodes = useScene.getState().nodes
  const walls = (id: string) =>
    useScene.document.byParent(id).filter((node): node is WallNode => hasNativeTrait(node, 'joins'))
  const below = getLevelBelow(levelId as LevelNode['id'], nodes)
  return {
    nodes,
    walls: walls(levelId),
    below: below ? walls(below.id) : [],
    anchors: collectAlignmentAnchors(nodes, ''),
  }
}

/** Whether a side only goes along what stands. An invisible wall never does: it lies on no wall. */
export const goesAlongJoined = (start: PlanPoint, end: PlanPoint, { walls }: JoinedEndTargets) =>
  getWallLineKind() !== 'invisible' && wallSegmentsCoverSegment(start, end, walls)

/** How far a placed end reaches for what it joins. */
export const joinedEndRadius = (free: boolean) =>
  free ? 1e-3 : isMagneticSnapActive() ? TUNING.wall.join : TUNING.wall.touch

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

export function snapJoinedEnd(args: {
  raw: PlanPoint
  points: readonly PlanPoint[]
  parentId: string
  targets: JoinedEndTargets
  alt: boolean
  /** The end sets a direction from the last point (a rectangle's corner does not). */
  directed: boolean
  /** A run past its first point: where it began, and the direction it holds square to. */
  run?: { start: PlanPoint; reference: PlanPoint | null }
  length?: number | null
  heading?: number | null
}): { point: PlanPoint; targetIds: string[] } {
  const { raw, points, targets, alt, directed, run } = args
  const start = points.at(-1)
  const settle = (point: PlanPoint, targetIds: string[] = []) => {
    if (!start || !directed || (args.length == null && args.heading == null))
      return { point, targetIds }
    return { point: typedEnd(points, point, args), targetIds: [] }
  }
  if (alt) {
    clearJoinedEndFeedback()
    return settle(raw)
  }
  const joinable = [
    ...targets.walls,
    ...invisibleWallDraftSnapLines(),
    ...drawnSides(points, args.parentId),
  ]
  if (run && start) {
    const caught = snapWallRunDraftPoint({
      point: raw,
      start,
      runStart: run.start,
      reference: run.reference,
      walls: joinable,
      free: isWallRunFree(),
    })
    publishWallRunFeedback(caught)
    return settle([...caught.point], [...caught.targetWallIds])
  }
  const magnetic = isMagneticSnapActive()
  const angle = !!start && directed && isAngleSnapActive()
  const caught = snapWallDraftPointDetailed({
    point: raw,
    walls: [...joinable, ...targets.below],
    bodyWalls: joinable,
    captureWallBodies: true,
    start: angle ? start : undefined,
    angleSnap: angle,
    magnetic,
  })
  let point = caught.point
  if (!isAlignmentGuideActive() || !targets.anchors.length) useAlignmentGuides.getState().clear()
  else {
    const aligned = resolveAlignment({
      moving: [{ nodeId: '__drawn-end__', kind: 'corner', x: point[0], z: point[1] }],
      candidates: targets.anchors,
      threshold: TUNING.line.align,
    })
    // Without the magnetic pull, a guide to a far corner would read as a join that is not there.
    useAlignmentGuides
      .getState()
      .set(
        magnetic
          ? aligned.guides
          : aligned.guides.filter(
              ({ anchor }) =>
                Math.hypot(point[0] - anchor.x, point[1] - anchor.z) <= TUNING.wall.touch,
            ),
      )
    if (aligned.snap && magnetic && !angle && !caught.snap)
      point = [point[0] + aligned.snap.dx, point[1] + aligned.snap.dz]
  }
  useWallSnapIndicator
    .getState()
    .set(
      caught.snap
        ? { x: point[0], z: point[1], kind: caught.snap, wallIds: caught.targetWallIds }
        : null,
    )
  return settle(point, caught.targetWallIds)
}
