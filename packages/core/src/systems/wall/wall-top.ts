import { RAILING_GUARD_HEIGHT } from '../../schema/nodes/railing-wall'
import type { WallNode, WallTopProfilePoint } from '../../schema/nodes/wall'
import { getWallStationAtChordFraction } from './wall-curve'

/**
 * Minimum wall body height in meters. Governs both the wall height
 * arrow's lower drag bound and the slab-elevation clamp: a slab may not
 * rise past `storeyHeight - MIN_WALL_HEIGHT` while a plane-bound wall
 * elects it as its base, or the wall's extrusion (plane minus base)
 * would collapse below this minimum.
 */
export const MIN_WALL_HEIGHT = 0.5
export const MIN_WALL_END_HEIGHT = 0.01

/**
 * Clamps a wall's end-height offset so the lower end of the wall never
 * collapses below `minEndHeight` (0.01 m by default).
 */
export function clampWallEndHeightOffset(
  endHeightOffset: number | undefined,
  bodyHeight: number,
  minEndHeight = MIN_WALL_END_HEIGHT,
): number {
  if (!endHeightOffset) return 0
  const maxNegativeOffset = -(Math.max(minEndHeight, bodyHeight) - minEndHeight)
  const clamped = Math.max(endHeightOffset, maxNegativeOffset)
  return clamped === 0 ? 0 : clamped
}

export function wallFollowsStorey(
  wall: Pick<WallNode, 'height' | 'supportSlabId' | 'wallType' | 'top' | 'topProfile'>,
  authoredStoreyHeight: number | null,
): boolean {
  // A railing is a guard as tall as itself, never the storey (36 in when it says nothing).
  if (wall.top !== undefined || wall.topProfile || wall.wallType === 'railing') return false
  return (
    wall.height == null ||
    (authoredStoreyHeight !== null &&
      wall.supportSlabId !== 'ground' &&
      Math.abs(wall.height - authoredStoreyHeight) <= 1e-6)
  )
}

/**
 * The top edge of a wall along its own line: heights above its base at chord fractions `t`, from its
 * start to its end, straight between two. A flat or sloped top is its two ends; a shaped one has a
 * point wherever it turns. The one form every reader of a top that is not flat goes by.
 */
export type WallTopLine = readonly WallTopProfilePoint[]

/** The fields of a wall's top that are worked out while it follows something. */
export const wallTopShown = ['height', 'topProfile'] as const

/** A wall as what works out its top is given it: without the top it shows, which it cannot read. */
export type WallFollower = Omit<WallNode, (typeof wallTopShown)[number]>

export const asFollower = (wall: WallNode): WallFollower => {
  const { height: _height, topProfile: _shape, ...follower } = wall
  return follower
}

export type WallTopFields = Partial<Pick<WallNode, 'height' | 'endHeightOffset' | 'topProfile'>>

/** The height of a top line at `t`; `beyond` carries its first and last pieces on past the ends. */
export function wallTopAt(line: WallTopLine, t: number, beyond = false): number {
  const next = line.findIndex((point) => point.t >= t)
  const to = Math.max(1, next < 0 ? line.length - 1 : next)
  const [a, b] = [line[to - 1]!, line[to]!]
  const along = (t - a.t) / Math.max(b.t - a.t, 1e-9)
  const height = a.height + (b.height - a.height) * (beyond ? along : clamp01(along))
  return beyond ? Math.max(height, Math.min(MIN_WALL_END_HEIGHT, a.height, b.height)) : height
}
const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

/** The part of a top line between `from` and `to`, measured anew from 0 to 1. */
export function wallTopPiece(line: WallTopLine, from: number, to: number): WallTopProfilePoint[] {
  return [
    { t: 0, height: wallTopAt(line, from) },
    ...line
      .filter(({ t }) => t > from + 1e-7 && t < to - 1e-7)
      .map(({ t, height }) => ({ t: (t - from) / (to - from), height })),
    { t: 1, height: wallTopAt(line, to) },
  ]
}

export const highestWallTop = (line: WallTopLine): number =>
  Math.max(...line.map(({ height }) => height))

/** Whether a wall's top takes a shape of its own, a gable's say: no roof stands on one. */
export const hasOwnShape = (wall: WallTopFields): boolean =>
  !!wall.topProfile && !wallTopIsLevel(wall)

/** Whether a wall's top is one height all along it. */
export const wallTopIsLevel = ({ topProfile, endHeightOffset = 0 }: WallTopFields): boolean =>
  topProfile
    ? highestWallTop(topProfile) - lowestWallTop(topProfile) <= 1e-4
    : Math.abs(endHeightOffset) <= 1e-5

/** The lowest height of a top line between two places on it. */
export const lowestWallTop = (line: WallTopLine, from = 0, to = 1): number =>
  Math.min(...wallTopPiece(line, from, to).map(({ height }) => height))

export const reverseWallTop = (line: WallTopLine): WallTopProfilePoint[] =>
  line.map(({ t, height }) => ({ t: 1 - t, height })).reverse()

/** Drops the points of a top line that lie on the straight between their neighbours. */
export function plainWallTop(line: WallTopLine): WallTopProfilePoint[] {
  const kept = [line[0]!]
  for (let i = 1; i < line.length - 1; i++) {
    const [from, at, to] = [kept.at(-1)!, line[i]!, line[i + 1]!]
    const straight =
      from.height + ((to.height - from.height) * (at.t - from.t)) / Math.max(to.t - from.t, 1e-9)
    if (Math.abs(at.height - straight) > 1e-4) kept.push(at)
  }
  return [...kept, line.at(-1)!]
}

/** A top line no lower than `floor`: it turns where it comes up from it. */
export const raisedLine = (line: WallTopLine, floor: number): WallTopProfilePoint[] =>
  line.flatMap((point, i) => {
    const next = line[i + 1]
    const kept = { t: point.t, height: Math.max(floor, point.height) }
    if (!next || point.height < floor === next.height < floor) return [kept]
    const along = (floor - point.height) / (next.height - point.height)
    return [kept, { t: point.t + (next.t - point.t) * along, height: floor }]
  })

/**
 * What a wall stores for a top line that is a roof's or was once: its highest point, and its shape,
 * a level one too, so that it is never read as the top of its storey.
 */
export const wallTopShape = (line: WallTopLine): WallTopFields => ({
  height: highestWallTop(line),
  endHeightOffset: undefined,
  topProfile: plainWallTop(line),
})

/**
 * The fields by which a wall lets go of what its top follows, the one way to do it: it keeps the
 * shape it has as its own, or goes back to the top of its storey.
 */
export const releaseTop = (wall: WallNode, how: 'keep' | 'storey'): Partial<WallNode> => {
  const { height, topProfile } = how === 'keep' ? wall : ({} as Partial<WallNode>)
  return { top: undefined, height, ...(wall.topProfile && { topProfile }) }
}

/** The stored shape at the wall's height, which is its highest point; undefined for a plain top. */
function shapedTop(wall: Pick<WallNode, 'height' | 'topProfile'>): WallTopLine | undefined {
  const shape = wall.topProfile
  if (!shape) return undefined
  const lift = (wall.height ?? highestWallTop(shape)) - highestWallTop(shape)
  if (Math.abs(lift) < 1e-9) return shape
  return raisedLine(
    shape.map(({ t, height }) => ({ t, height: height + lift })),
    MIN_WALL_END_HEIGHT,
  )
}

/**
 * Where the centre of an opening `width` wide may stand along the wall, in stations from `min` to
 * `max`, for `need` to stay under the top all across it.
 */
export function wallOpeningCentres(
  wall: Pick<WallNode, 'start' | 'end' | 'curveOffset'>,
  line: WallTopLine,
  width: number,
  need: number,
  min: number,
  max: number,
): [number, number][] {
  const spans: [number, number][] = []
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1]!, line[i]!]
    // A hair under is on the line: what is held at its limit stays there.
    const [over, then] = [a, b].map(({ height }) =>
      Math.abs(height - need) < 1e-6 ? 0 : height - need,
    ) as [number, number]
    if (over < 0 && then < 0) continue
    const cross = a.t + ((b.t - a.t) * over) / (over - then || 1)
    const from = getWallStationAtChordFraction(wall, over < 0 ? cross : a.t)
    const to = getWallStationAtChordFraction(wall, then < 0 ? cross : b.t)
    const last = spans.at(-1)
    if (last && from <= last[1] + 1e-5) last[1] = to
    else spans.push([from, to])
  }
  return spans.flatMap(([from, to]): [number, number][] => {
    const lo = Math.max(min, from + width / 2)
    const hi = Math.min(max, to - width / 2)
    return lo <= hi + 1e-4 ? [[lo, Math.max(lo, hi)]] : []
  })
}

/**
 * Wall-top inversion (vertical building model): a wall with no stored
 * `height` is plane-bound — its top sits at the storey plane (level-local
 * Y = the level's stored height), so a slab lifting the wall's base makes
 * the wall shorter, never taller, and no gap can open at the top of a
 * level. An explicit height equal to the authored storey height expresses the
 * same storey-top intent, even when the resolved plane is clamped or lifted.
 * Other explicit walls stand on their elected support; ground-hosted walls
 * always retain their authored body height.
 *
 * Returns the top in level-local Y (same frame as `electedBase`) at chord fraction `t`
 * ($t = 0$ is the start, $t = 1$ the end); a sloped or raked top differs along the wall.
 */
export function resolveWallTop(
  wall: Pick<
    WallNode,
    'height' | 'supportSlabId' | 'wallType' | 'top' | 'topProfile' | 'endHeightOffset'
  >,
  storeyHeight: number,
  electedBase: number,
  authoredStoreyHeight: number | null = storeyHeight,
  t = 0,
  coveringTop = Number.POSITIVE_INFINITY,
): number {
  const shape = shapedTop(wall)
  if (shape) return electedBase + wallTopAt(shape, t)
  // Only a railing reaches the fallback with no height of its own.
  const top = wall.top
    ? Math.min(wall.top.value ?? electedBase + (wall.height ?? 0), coveringTop)
    : wallFollowsStorey(wall, authoredStoreyHeight)
      ? storeyHeight
      : electedBase + (wall.height ?? RAILING_GUARD_HEIGHT)
  if (!wall.endHeightOffset) return top
  return top + clampWallEndHeightOffset(wall.endHeightOffset, top - electedBase) * t
}

/** {@link resolveWallTop} all along the wall, as heights over the elected base. */
export function resolveWallTopLine(
  wall: Parameters<typeof resolveWallTop>[0],
  storeyHeight: number,
  electedBase: number,
  authoredStoreyHeight: number | null = storeyHeight,
  coveringTop = Number.POSITIVE_INFINITY,
): WallTopLine {
  return (
    shapedTop(wall) ??
    [0, 1].map((t) => ({
      t,
      height:
        resolveWallTop(wall, storeyHeight, electedBase, authoredStoreyHeight, t, coveringTop) -
        electedBase,
    }))
  )
}

/**
 * Extruded height of the wall body: {@link resolveWallTop} minus the
 * elected base. Base convention: the elected slab-support elevation itself
 * — the viewer computes `effectiveBaseElevation = min(baseElevation,
 * slabElevation)` and defaults `baseElevation` to the elected elevation,
 * so with only the election in hand the two coincide. Fill-down below the
 * elected base (`baseSegments`) is a geometry detail the extruder handles
 * separately and never changes where the top sits.
 *
 * Equivalently: the wall-local Y of the wall's top, measured from the wall
 * mesh origin (which sits at `electedBase`). May be non-positive when a
 * slab reaches the storey plane; callers own the degenerate-geometry
 * policy.
 */
export function resolveWallEffectiveHeight(
  wall: Pick<
    WallNode,
    'height' | 'supportSlabId' | 'wallType' | 'top' | 'topProfile' | 'endHeightOffset'
  >,
  storeyHeight: number,
  electedBase: number,
  authoredStoreyHeight: number | null = storeyHeight,
  t = 0,
  coveringTop = Number.POSITIVE_INFINITY,
): number {
  return (
    resolveWallTop(wall, storeyHeight, electedBase, authoredStoreyHeight, t, coveringTop) -
    electedBase
  )
}
