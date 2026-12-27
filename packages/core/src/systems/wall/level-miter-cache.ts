import type { WallNode } from '../../schema'
import type { WallMiterData } from './wall-footprint'
import { calculateWallMiters } from './wall-joins'

/** Every document field read by the miter solver, including its curve/frame helpers. */
function miterInputs(wall: WallNode) {
  return [
    wall.id,
    ...wall.start,
    ...wall.end,
    wall.thickness,
    wall.curveOffset,
    wall.justification,
    wall.frontSide,
    wall.backSide,
    wall.links?.length,
    ...(wall.links ?? []).flatMap((l) => [l.port, l.target, l.targetPort]),
  ]
}

export function sameMiterInputs(a: WallNode[], b: WallNode[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  return a.every((wall, index) => {
    const other = b[index]!
    if (wall === other) return true
    const values = miterInputs(other)
    return miterInputs(wall).every((value, index) => value === values[index])
  })
}

const levels = new Map<
  string,
  { revision: ReturnType<typeof miterInputs>[]; data: WallMiterData }
>()

/** Shared by document daylight and the live wall builder; headless records may be mutable. */
export function getCachedLevelMiters(levelId: string, walls: WallNode[]): WallMiterData {
  const cached = levels.get(levelId)
  // Capture scalar values so an in-place headless edit still invalidates the solution.
  const revision = walls.map(miterInputs)
  if (
    cached &&
    cached.revision.length === revision.length &&
    revision.every(
      (values, i) =>
        values.length === cached.revision[i]!.length &&
        values.every((value, j) => cached.revision[i]![j] === value),
    )
  )
    return cached.data
  const data = calculateWallMiters(walls)
  levels.set(levelId, { revision, data })
  if (levels.size > 128) levels.delete(levels.keys().next().value!)
  return data
}

export function clearLevelMiterCache(): void {
  levels.clear()
}
