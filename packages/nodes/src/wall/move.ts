import {
  type AnyNodeId,
  getPerpendicularWallMoveAxis,
  type HandleEditPlan,
  needsRoom,
  noWallEdit,
  type PointHandle,
  planWallLines,
  sameWallPoint,
  type WallNode,
  type WallPlanPoint,
  type WallReason,
  wallEdit,
  wallsStuck,
} from '@pascal-app/core'
import {
  getSegmentGridStep,
  isWallRunFree,
  nearestWallParallelTarget,
  publishWallParallelGuide,
  snapScalarToGrid,
  type WallParallelTarget,
  wallParallelTargets,
  wordedWallEdit,
} from '@pascal-app/editor'
import { type Line, lastThatFits, type Nodes, readWallLevel, type WallLevel } from './edit-plan'
import { planDetachedWallMove } from './end-move'

/** The edit that puts the wall there: shown while it is in hand, written by the release. */
function editAt(level: WallLevel, to: Line, alone: boolean, stopped: WallReason | null) {
  const { nodes, wall, inHand } = level
  if (alone || inHand)
    return wallEdit(level, planDetachedWallMove(nodes, wall.id as AnyNodeId, to), {
      stopped,
      detached: true,
    })
  const { changes, stuck } = planWallLines(level, new Map([[wall.id, to]]))
  return wallEdit(level, changes, { stuck, stopped, held: wall.id })
}

/**
 * The grip a whole wall moves by, in both views and from Move: carried square to itself, onto the
 * parallel walls it lines up with or the grid. The walls it meets follow and rooms with them; Alt
 * takes it alone, exactly with the pointer.
 */
export function wallMoveHandle(own: WallNode): PointHandle<WallNode> {
  const id = own.id as AnyNodeId
  let level: WallLevel | null = null
  const read = (nodes: Nodes) => {
    if (level?.nodes !== nodes) level = readWallLevel(id, nodes)
    return level
  }
  let lines: { level: WallLevel; key: string; targets: WallParallelTarget[] } | null = null
  const lineUps = (level: WallLevel, wall: WallNode, axis: WallPlanPoint) => {
    // Turned with R and T, the wall lines up with other walls.
    const key = `${axis}`
    if (lines?.level !== level || lines.key !== key)
      lines = { level, key, targets: wallParallelTargets(wall, axis, level.walls) }
    return lines.targets
  }
  let stopped: WallReason | null = null
  let planned: { level: WallLevel; key: string; edit: HandleEditPlan } | null = null
  return {
    kind: 'point',
    // On the plan the wall's own body is what is dragged.
    planProjection: 'omit',
    placement: {
      // Clear of the base arrow in the middle of the foot, and of the ends.
      position: ({ start, end }) => [
        Math.hypot(end[0] - start[0], end[1] - start[1]) * 0.75,
        0.02,
        0,
      ],
    },
    apply: (initial, [x, , z], scene, modifiers) => {
      const { start, end } = initial
      const middle = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2] as const
      const axis = getPerpendicularWallMoveAxis(start, end)
      const level = read(scene.nodes())
      stopped = null
      if (!axis || !level) return { start, end }
      const free = isWallRunFree(modifiers)
      const from = middle[0] * axis[0] + middle[1] * axis[1]
      const raw = x * axis[0] + z * axis[1]
      // Until the hand moves, a wall off the grid stays there.
      if (Math.abs(raw - from) < 1e-6) return { start, end }
      const lineUp = free ? null : nearestWallParallelTarget(lineUps(level, initial, axis), raw)
      publishWallParallelGuide(lineUp)
      const by =
        (lineUp ? lineUp.position : snapScalarToGrid(raw, free ? 0 : getSegmentGridStep())) - from
      const at = (by: number): Line => {
        const carried = (point: WallPlanPoint): WallPlanPoint => [
          point[0] + axis[0] * by,
          point[1] + axis[1] * by,
        ]
        return { start: carried(start), end: carried(end) }
      }
      const stuckAt = (line: Line) =>
        level.inHand ? null : wallsStuck(level, new Map([[id, line]]))
      const fits = (line: Line) => !needsRoom(stuckAt(line))
      const wanted = modifiers?.altKey ? null : stuckAt(at(by))
      if (!needsRoom(wanted)) return at(by)
      // As far as the doors and windows on the walls beside it leave room.
      stopped = wanted
      if (!fits(at(0))) return { start: level.wall.start, end: level.wall.end }
      return lastThatFits((t) => at(by * t), fits)
    },
    plan: (_initial, patch, scene, modifiers) => {
      const level = read(scene.nodes())
      const { start, end } = patch
      if (!level || !start || !end) return null
      const alone = !!modifiers?.altKey
      const key = `${start},${end},${alone},${needsRoom(stopped) ? stopped.needs.id : stopped}`
      if (planned?.level !== level || planned.key !== key)
        planned = {
          level,
          key,
          edit: wordedWallEdit(
            !level.inHand &&
              sameWallPoint(start, level.wall.start) &&
              sameWallPoint(end, level.wall.end)
              ? noWallEdit(stopped)
              : editAt(level, { start, end }, alone, stopped),
          ),
        }
      return planned.edit
    },
  }
}
