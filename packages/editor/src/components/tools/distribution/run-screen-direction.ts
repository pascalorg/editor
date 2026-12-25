import { TUNING } from '@pascal-app/core'

type Point2 = readonly [number, number]

export function screenDirectionScore(origin: Point2, tip: Point2, pointer: Point2): number {
  const dx = tip[0] - origin[0],
    dy = tip[1] - origin[1]
  const length = Math.hypot(dx, dy)
  if (length < 2) return Infinity
  const px = pointer[0] - origin[0],
    py = pointer[1] - origin[1]
  const distance = Math.hypot(px, py)
  if (px * dx + py * dy <= 0 || distance < 4) return Infinity
  return (
    Math.hypot(px / distance - dx / length, py / distance - dy / length) * Math.min(distance, 100)
  )
}

/**
 * Whether the pointer is on a guide that climbs or falls. From most views such a guide crosses the
 * floor on screen, so a pointer that is only roughly in line with it is pointing at the floor.
 */
export function onScreenGuide(
  origin: Point2,
  tip: Point2,
  pointer: Point2,
  followed: boolean,
): boolean {
  const dx = tip[0] - origin[0],
    dy = tip[1] - origin[1]
  const length = Math.hypot(dx, dy)
  if (length < 2) return false
  const px = pointer[0] - origin[0],
    py = pointer[1] - origin[1]
  const along = (px * dx + py * dy) / length
  const reach = Math.max(0, followed ? along : Math.min(along, length))
  const away = Math.hypot(px - (dx / length) * reach, py - (dy / length) * reach)
  return away <= (followed ? TUNING.run.climbHeldPx : TUNING.run.climbPx)
}

export function chooseScreenDirection(scores: readonly number[], previous: number): number {
  let best = -1
  for (let i = 0; i < scores.length; i++) {
    if (Number.isFinite(scores[i]) && (best < 0 || scores[i]! < scores[best]!)) best = i
  }
  if (
    best >= 0 &&
    previous >= 0 &&
    Number.isFinite(scores[previous]) &&
    scores[previous]! <= scores[best]! + 4
  )
    return previous
  return best
}
