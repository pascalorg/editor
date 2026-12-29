import { roomsOf } from '../../runtime/node-queries'
import type { AnyNode, SlabNode } from '../../schema'
import type { WallSlabSupportSegment } from './slab-support'

/** Sub-interval along a segment or polyline: [start, end] in length units. */
export type LengthInterval = [number, number]

export function mergeIntervals(intervals: LengthInterval[]): LengthInterval[] {
  if (intervals.length <= 1) return intervals
  const sorted = [...intervals].sort((a, b) => a[0] - b[0])
  const merged: LengthInterval[] = [[sorted[0]![0], sorted[0]![1]]]
  for (let i = 1; i < sorted.length; i++) {
    const [intervalStart, intervalEnd] = sorted[i]!
    const last = merged[merged.length - 1]!
    if (intervalStart <= last[1] + 1e-9) {
      last[1] = Math.max(last[1], intervalEnd)
    } else {
      merged.push([intervalStart, intervalEnd])
    }
  }
  return merged
}

/** Total length of a merged (sorted, disjoint) interval list. */
export function intervalsLength(intervals: readonly LengthInterval[]): number {
  let total = 0
  for (const [intervalStart, intervalEnd] of intervals) total += intervalEnd - intervalStart
  return total
}

/** Each line's intervals as fractions of its length. */
export const asFractions = (
  lines: readonly (readonly LengthInterval[])[],
  lengths: readonly number[],
): LengthInterval[][] =>
  lines.map((intervals, line) =>
    lengths[line]! < 1e-9
      ? []
      : intervals.map(([a, b]): LengthInterval => [a / lengths[line]!, b / lengths[line]!]),
  )

/** `base` minus `cut`. Both inputs may be unsorted; the result is merged. */
export function subtractIntervals(base: LengthInterval[], cut: LengthInterval[]): LengthInterval[] {
  if (base.length === 0 || cut.length === 0) return mergeIntervals(base)
  const cuts = mergeIntervals(cut)
  const result: LengthInterval[] = []
  for (const [baseStart, baseEnd] of mergeIntervals(base)) {
    let cursor = baseStart
    for (const [cutStart, cutEnd] of cuts) {
      if (cutEnd <= cursor) continue
      if (cutStart >= baseEnd) break
      if (cutStart > cursor) result.push([cursor, cutStart])
      cursor = cutEnd
      if (cursor >= baseEnd) break
    }
    if (cursor < baseEnd) result.push([cursor, baseEnd])
  }
  return result
}

/** Fraction of a line's length below which two marks along it are one. */
const SAME_MARK = 1e-7

/** Whether another level of the same building lies under this one, so its walls stand on a storey plane. */
export function standsOnLowerStorey(
  levelId: string | null | undefined,
  nodes?: Readonly<Record<string, AnyNode>>,
): boolean {
  const level = levelId ? nodes?.[levelId] : undefined
  if (level?.type !== 'level') return false
  const building = nodes?.[level.parentId ?? '']
  // Reads the building's own list: scanning the scene here would run once per wall.
  return (
    building?.type === 'building' &&
    building.children.some((id) => {
      const other = nodes?.[id]
      return other?.type === 'level' && other.level < level.level
    })
  )
}

/**
 * The plans of a level's rooms declared to have no floor (`hasFloor: false`). An upper wall's base is
 * taken down only beside one: elsewhere a gap over the storey below may be meant, and scenes drawn
 * before the joint was closed keep their wall bases as they were.
 */
export function floorlessRooms(
  levelId: string | null | undefined,
  nodes?: Readonly<Record<string, AnyNode>>,
): Array<{ outer: Array<[number, number]>; holes: Array<Array<[number, number]>> }> {
  if (!levelId || !nodes) return []
  return roomsOf(nodes, levelId)
    .filter((zone) => zone.hasFloor === false && zone.polygon.length >= 3)
    .map((zone) => ({ outer: zone.polygon, holes: zone.holes ?? [] }))
}

/** A slab a wall stands on: its top, and where it carries each of the wall's lines, as fractions. */
export type WallSupport = {
  slab: SlabNode
  elevation: number
  runs: readonly (readonly LengthInterval[])[]
}

/** Where a wall stands on a floor resting on the storey plane, not on a raised platform. */
const floorsOnPlane = (supports: readonly WallSupport[], plane: number) =>
  supports
    .filter(({ slab, elevation }) => elevation - slab.thickness <= plane + 1e-4)
    .map(({ elevation, runs }) => ({
      elevation,
      runs: mergeIntervals(runs.flat() as LengthInterval[]),
    }))

/**
 * An upper storey's wall base, taken down to the storey plane over a void. The walls below stop at
 * that plane, and only a slab's own body can close the joint up to an elected base above it. Support
 * reaches further than bodies do (a base plate carries the walls of a floorless void), so where a
 * face has no body under it the wall itself fills down. What the wall elects stays: nothing hosted
 * on it moves.
 *
 * `covered` holds, slab by slab, the stretches of each of the wall's `faces` lines its body lies
 * under, as fractions of that line; `floorless` the stretches of each line in a floorless room.
 * `supports` are the slabs this wall stands on, which tell a floor from a raised platform, whose
 * walls keep their base: a slab elsewhere on the storey says nothing about it.
 */
export function fillBaseOverVoid(
  base: readonly WallSlabSupportSegment[],
  plane: number,
  covered: readonly (readonly (readonly LengthInterval[])[])[],
  floorless: readonly (readonly LengthInterval[])[],
  supports: readonly WallSupport[],
): WallSlabSupportSegment[] {
  const floors = floorsOnPlane(supports, plane)
  const marks = [
    ...covered.flat(2),
    ...floorless.flat(),
    ...floors.flatMap(({ runs }) => runs),
  ].flat()
  const within = (runs: readonly LengthInterval[], t: number) =>
    runs.some(([from, to]) => t >= from - SAME_MARK && t <= to + SAME_MARK)
  const onFloor = (elevation: number, t: number) =>
    floors.some((floor) => Math.abs(floor.elevation - elevation) <= 1e-4 && within(floor.runs, t))
  const overVoid = (t: number) =>
    floorless.some((runs) => within(runs, t)) &&
    floorless.some((_, face) => !covered.some((body) => within(body[face]!, t)))
  const filled: WallSlabSupportSegment[] = []
  for (const segment of base) {
    const cuts = [segment.start, ...marks, segment.end]
      .filter((mark) => mark >= segment.start && mark <= segment.end)
      .sort((a, b) => a - b)
    for (let i = 1; i < cuts.length; i++) {
      const [start, end] = [cuts[i - 1]!, cuts[i]!]
      if (end - start < SAME_MARK) continue
      const middle = (start + end) / 2
      const elevation =
        segment.elevation > plane && onFloor(segment.elevation, middle) && overVoid(middle)
          ? plane
          : segment.elevation
      const previous = filled.at(-1)
      if (previous && Math.abs(previous.elevation - elevation) <= 1e-4) previous.end = end
      else filled.push({ start, end, elevation })
    }
  }
  return filled
}
