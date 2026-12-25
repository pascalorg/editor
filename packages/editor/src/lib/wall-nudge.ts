/**
 * Arrow keys nudge the selected wall square to itself in the floor plan: one
 * inch a press (a centimetre in metric), or less when a parallel wall it lines
 * up with comes first (`wall-parallel-snap`), so it stops flush. The arrow's
 * direction on screen picks the way; an arrow along the wall does nothing.
 * The nudge is the side arrows' push (`commitRoomPush`), so joined walls
 * follow, jogs and overlaps come out as when the wall is pushed. A key held
 * down is shown as it goes and is one undo step (`holdKey`).
 */

import {
  type AnyNodeId,
  getPerpendicularWallMoveAxis,
  isNativeWall,
  nodeRegistry,
  type SeparatorNode,
  useScene,
  type WallNode,
  type WallPlanPoint,
} from '@pascal-app/core'
import { notifyUserEditCommitted, useViewer } from '@pascal-app/viewer'
import { commitOrSay } from './commit-or-say'
import { holdKey } from './held-key'
import {
  commitRoomPush,
  endRoomPushPreview,
  endWallGroupDimensions,
  previewRoomPush,
  showWallGroupDimensions,
  type WallPushSpan,
} from './room-handle-drag'
import { levelSeparatorLines, separatorWallLine } from './separator-lines'
import { nudgeWallPosition, wallParallelTargets } from './wall-parallel-snap'

/** One nudge in feet and inches, in metres. */
export const WALL_NUDGE_IMPERIAL = 0.0254
/** One nudge in metric, in metres. */
export const WALL_NUDGE_METRIC = 0.01

const ARROW_SCREEN_DIRECTIONS: Record<string, [number, number]> = {
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
}

// An arrow within about 67° of the wall's own direction runs along it.
const MIN_ACROSS = 0.4

/** True for the four bare arrow keys. */
export function isWallNudgeKey(key: string): boolean {
  return key in ARROW_SCREEN_DIRECTIONS
}

/**
 * The plan direction an arrow points on screen: the shown floor plan's scene
 * transform, turned or not, maps it back. Null when no floor plan is shown.
 */
export function floorplanArrowDirection(key: string): WallPlanPoint | null {
  const screen = ARROW_SCREEN_DIRECTIONS[key]
  if (!screen || typeof document === 'undefined') return null
  const scenes = document.querySelectorAll<SVGGraphicsElement>('[data-floorplan-scene]')
  for (const scene of scenes) {
    const rect = scene.ownerSVGElement?.getBoundingClientRect()
    const ctm = scene.getScreenCTM()
    if (!ctm || !rect || rect.width === 0 || rect.height === 0) continue
    const inverse = ctm.inverse()
    const origin = new DOMPoint(0, 0).matrixTransform(inverse)
    const tip = new DOMPoint(screen[0], screen[1]).matrixTransform(inverse)
    const dx = tip.x - origin.x
    const dz = tip.y - origin.y
    const length = Math.hypot(dx, dz)
    if (length > 1e-12) return [dx / length, dz / length]
  }
  return null
}

/**
 * How far (signed, along the wall's move axis) one nudge of `wall` in plan
 * direction `direction` goes; null when the direction runs along the wall.
 */
export function wallNudgeDistance(
  wall: WallNode,
  direction: WallPlanPoint,
  walls: readonly WallNode[],
  step: number,
): { axis: WallPlanPoint; distance: number } | null {
  const axis = getPerpendicularWallMoveAxis(wall.start, wall.end)
  if (!axis) return null
  const across = direction[0] * axis[0] + direction[1] * axis[1]
  if (Math.abs(across) < MIN_ACROSS) return null
  const position = wall.start[0] * axis[0] + wall.start[1] * axis[1]
  const end = nudgeWallPosition(
    wallParallelTargets(wall, axis, walls),
    position,
    Math.sign(across) * step,
  )
  return { axis, distance: end - position }
}

type Nudge = { wallId: string; axis: WallPlanPoint; distance: number }
let held: (Nudge & { key: string; hold: ReturnType<typeof holdKey> }) | null = null

/** Where a held key has brought a wall, which the scene does not have yet. */
const nudged = (wall: WallNode, { axis, distance }: Nudge): WallNode => {
  const shift = ([x, z]: WallPlanPoint): WallPlanPoint => [
    x + axis[0] * distance,
    z + axis[1] * distance,
  ]
  return { ...wall, start: shift(wall.start), end: shift(wall.end) }
}

const push = (span: WallPushSpan, { axis, distance }: Nudge) => {
  if (commitRoomPush(span, axis, distance, notifyUserEditCommitted).ok) notifyUserEditCommitted()
}

/**
 * Nudge the one selected wall for an arrow key while the floor plan is shown.
 * An invisible wall nudges the same way, as a line: it stops flush with the
 * walls and the other invisible walls, and those joined to it follow.
 * Returns true when the key was used.
 */
export function nudgeSelectedWall(key: string): boolean {
  const { selectedIds } = useViewer.getState().selection
  if (selectedIds.length !== 1) return false
  if (held && (held.key !== key || held.wallId !== selectedIds[0])) held.hold.release()
  const nodes = useScene.getState().nodes
  const selected = nodes[selectedIds[0] as AnyNodeId]
  if (!selected) return false
  const drawn = nodeRegistry.forNode(selected)?.capabilities.boundsRooms === 'line'
  const line = drawn
    ? separatorWallLine(selected as SeparatorNode)
    : isNativeWall(selected)
      ? selected
      : null
  if (!line) return false
  const direction = floorplanArrowDirection(key)
  if (!direction) return false

  const walls = useScene.document
    .byParent(selected.parentId)
    .filter((entry): entry is WallNode => isNativeWall(entry))
  const step = useViewer.getState().unit === 'imperial' ? WALL_NUDGE_IMPERIAL : WALL_NUDGE_METRIC
  const next = wallNudgeDistance(
    held ? nudged(line, held) : line,
    direction,
    drawn
      ? [...walls, ...levelSeparatorLines(nodes, selected.parentId, new Set([selected.id]))]
      : walls,
    step,
  )
  if (!next) return false
  const span: WallPushSpan = {
    wallId: selected.id,
    t0: 0,
    t1: 1,
    ...(drawn && { separators: [{ separatorId: selected.id, t0: 0, t1: 1 }] }),
  }
  const distance = (held?.distance ?? 0) + next.distance
  const { refused, asks } = previewRoomPush(span, next.axis, distance)
  if (refused || asks) {
    // Not past this unseen: what the key did so far is written, and this one more asks for itself.
    held?.hold.release()
    endRoomPushPreview()
    push(span, { wallId: selected.id, ...next })
    return true
  }
  if (selected.parentId)
    showWallGroupDimensions([selected.id], selected.parentId, [
      next.axis[0] * distance,
      next.axis[1] * distance,
    ])
  if (held) held.distance = distance
  else {
    const nudge = { wallId: selected.id, axis: next.axis, distance, key }
    const drop = () => {
      held = null
      endRoomPushPreview()
      endWallGroupDimensions()
    }
    const hold = holdKey({
      kind: 'wall-nudge',
      key,
      // Its way is square to the wall as it was: one changed meanwhile goes no further.
      stale: () => useScene.getState().nodes[selected.id] !== selected,
      onRelease: () => {
        drop()
        commitOrSay(() => push(span, nudge))
      },
      onCancel: drop,
    })
    held = Object.assign(nudge, { hold })
  }
  return true
}
